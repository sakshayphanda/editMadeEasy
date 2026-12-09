import json
from pathlib import Path
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

import httpx

from server.api import create_app, youtube_url


class ApiTests(IsolatedAsyncioTestCase):
    def client(self, app):
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost")

    async def test_suite_validates_uploads_and_cleans_up_download(self):
        directories = []

        async def worker(action, **data):
            if action == "capabilities":
                return {
                    "audio/reverse": {"available": True},
                    "pdf/split": {"available": False, "reason": "Install PDF dependencies."},
                }
            self.assertEqual(data["key"], "audio/reverse")
            self.assertEqual(data["settings"], {"format": "mp3"})
            directory = Path(data["directory"])
            directories.append(directory)
            self.assertEqual(Path(data["files"][0]["path"]).read_bytes(), b"source")
            output = directory / "result.mp3"
            output.write_bytes(b"test audio")
            return {"path": str(output), "format": "mp3"}

        files = {"files": ("source.wav", b"source")}
        settings = {"settings": '{"format":"mp3"}'}
        path = "/api/tools/audio/reverse"
        with patch("server.api.worker", worker):
            async with self.client(create_app()) as client:
                result = await client.get("/api/tools/capabilities")
                self.assertTrue(result.json()["audio/reverse"]["available"])
                result = await client.post("/api/tools/missing/tool", files=files, data=settings)
                self.assertEqual(result.status_code, 404)
                result = await client.post("/api/tools/pdf/split", files=files, data=settings)
                self.assertEqual(result.status_code, 503)
                self.assertEqual((await client.post(path, content=b"bad")).status_code, 415)
                result = await client.post(path, files=files, data={"settings": "bad"})
                self.assertEqual(result.status_code, 400)
                result = await client.post(path, files={"files": ("empty.wav", b"")}, data=settings)
                self.assertEqual(result.status_code, 400)
                result = await client.post(
                    path, files=files, data=settings, headers={"Origin": "https://other.example"}
                )
                self.assertEqual(result.status_code, 403)
                self.assertEqual(directories, [])
                result = await client.post(
                    path, files=files, data=settings, headers={"Origin": "http://localhost"}
                )
                self.assertEqual(result.status_code, 200)
                self.assertEqual(result.headers["content-type"], "audio/mpeg")
                self.assertEqual(result.content, b"test audio")
                self.assertFalse(directories[0].exists())

    def test_youtube_url_normalization(self):
        canonical = "https://www.youtube.com/watch?v=jNQXAC9IVRw"
        for url in [
            "https://youtu.be/jNQXAC9IVRw?t=2",
            canonical + "&list=abc",
            "https://m.youtube.com/shorts/jNQXAC9IVRw",
        ]:
            self.assertEqual(youtube_url(url), canonical)
        for url in [
            "https://youtube.com.evil.test/watch?v=jNQXAC9IVRw", "http://127.0.0.1",
            "file:///tmp/a", "https://youtube.com/playlist?list=abc",
            "https://user@youtube.com/watch?v=jNQXAC9IVRw", "https://youtu.be/invalid",
        ]:
            self.assertIsNone(youtube_url(url))

    async def test_youtube_validates_downloads_transcodes_and_rate_limits(self):
        fetched = []
        encoded = []

        def provider(request):
            self.assertEqual(str(request.url), "https://api.samplecut.app/v1/downloads")
            self.assertEqual(json.loads(request.content), {
                "url": "https://www.youtube.com/watch?v=jNQXAC9IVRw",
                "format": "mp3", "response": "file",
            })
            fetched.append(request)
            if len(fetched) == 1:
                raise httpx.ConnectError("Connection failed")
            if len(fetched) == 2:
                return httpx.Response(
                    429, headers={"Retry-After": "60"}, json={"error": {"message": "Please wait."}},
                )
            return httpx.Response(200, headers={"Content-Type": "audio/mpeg"}, content=b"test audio")

        def provider_client(**options):
            return httpx.AsyncClient(transport=httpx.MockTransport(provider), **options)

        async def worker(action, **data):
            self.assertEqual(action, "transcode")
            encoded.append(data["bitrate"])
            Path(data["output"]).write_bytes(Path(data["source"]).read_bytes())

        url = "https://youtu.be/jNQXAC9IVRw"
        path = "/api/youtube/audio"
        with patch("server.api.worker", worker):
            async with self.client(create_app(provider_client)) as client:
                for data in [{"url": "http://localhost", "bitrate": 128}, {"url": url, "bitrate": 999}]:
                    self.assertEqual((await client.post(path, json=data)).status_code, 400)
                too_large = await client.post(path, json={"url": "x" * 4096, "bitrate": 64})
                self.assertEqual(too_large.status_code, 413)
                self.assertEqual(too_large.json(), {"error": "Request is too large."})
                self.assertEqual(fetched, [])
                self.assertEqual((await client.post(path, json={"url": url, "bitrate": 64})).status_code, 502)
                limited = await client.post(path, json={"url": url, "bitrate": 64})
                self.assertEqual(limited.status_code, 429)
                self.assertEqual(limited.headers["retry-after"], "60")
                self.assertEqual(limited.json(), {"error": "Please wait."})
                for bitrate in (64, 320):
                    result = await client.post(path, json={"url": url, "bitrate": bitrate})
                    self.assertEqual(result.headers["content-type"], "audio/mpeg")
                    self.assertEqual(result.content, b"test audio")
                self.assertEqual(encoded, [64])
                for _ in range(6):
                    self.assertEqual((await client.post(path, json={"url": url, "bitrate": 320})).status_code, 200)
                limited = await client.post(path, json={"url": url, "bitrate": 320})
                self.assertEqual(limited.status_code, 429)
                self.assertIn("retry-after", limited.headers)
                self.assertEqual(len(fetched), 10)
