import asyncio
import json
import math
import os
import re
import signal
import time
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated
from urllib.parse import parse_qs, urlsplit

import httpx
import uvicorn
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.requests import ClientDisconnect

ROOT = Path(__file__).resolve().parent.parent
CATALOG = json.loads((ROOT / "src/app/features/suite/tools.json").read_text(encoding="utf-8"))
TOOLS = {f"{tool['group']}/{tool['id']}": tool for tool in CATALOG if tool["mode"] == "server"}
MIB = 1024 * 1024
JOB_TIMEOUT = 240
BITRATES = {8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 192, 224, 256, 320}
PROVIDER = "https://api.samplecut.app/v1/downloads"
NO_STORE = {"Cache-Control": "no-store"}
MIME = {
    "mp3": "audio/mpeg",
    "wav": "audio/wav",
    "flac": "audio/flac",
    "ogg": "audio/ogg",
    "m4a": "audio/mp4",
    "m4r": "audio/mp4",
    "mp4": "video/mp4",
    "webm": "video/webm",
    "mov": "video/quicktime",
    "mkv": "video/x-matroska",
    "gif": "image/gif",
    "png": "image/png",
    "jpg": "image/jpeg",
    "webp": "image/webp",
    "bmp": "image/bmp",
    "tiff": "image/tiff",
    "pdf": "application/pdf",
    "zip": "application/zip",
    "tar": "application/x-tar",
    "html": "text/html",
    "txt": "text/plain",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "woff": "font/woff",
    "woff2": "font/woff2",
    "ttf": "font/ttf",
    "otf": "font/otf",
    "epub": "application/epub+zip",
}

TOOL_ERROR = (
    "This file could not be processed with these settings. Check its format, time range, "
    "dimensions, and password, then try again."
)


async def worker(action, **data):
    payload = json.dumps({"action": action, **data}, allow_nan=False).encode()
    process = await asyncio.create_subprocess_exec(
        "node", "server/processing-worker.mjs",
        cwd=ROOT, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
    )
    try:
        stdout, _ = await process.communicate(payload)
    except asyncio.CancelledError:
        # The process group includes any engine started by the worker.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        await process.wait()
        raise
    if process.returncode:
        raise RuntimeError("The processing worker failed.")
    response = json.loads(stdout)
    if "error" in response:
        raise ValueError(response["error"])
    return response.get("result")


async def job_resources():
    with ExitStack() as resources:
        yield resources


async def reserve(lock, resources, message):
    if lock.locked():
        raise HTTPException(503, message)
    await lock.acquire()
    resources.callback(lock.release)


async def run_until_disconnected(request, work, timeout):
    async def wait_for_disconnect():
        while (await request.receive())["type"] != "http.disconnect":
            pass

    job = asyncio.create_task(work)
    disconnected = asyncio.create_task(wait_for_disconnect())
    try:
        done, _ = await asyncio.wait(
            (job, disconnected), timeout=timeout, return_when=asyncio.FIRST_COMPLETED
        )
        if job in done:
            return await job
        raise asyncio.TimeoutError
    finally:
        job.cancel()
        disconnected.cancel()
        await asyncio.gather(job, disconnected, return_exceptions=True)


def bounded_request(request, limit, error_message):
    size = 0

    async def receive():
        nonlocal size
        message = await request.receive()
        size += len(message.get("body", b""))
        if size > limit:
            raise HTTPException(413, error_message)
        return message

    return Request(request.scope, receive)


def youtube_url(value):
    if not isinstance(value, str):
        return None
    try:
        url = urlsplit(value.strip())
        if (
            url.scheme not in {"http", "https"}
            or url.username is not None
            or url.port not in {None, 443 if url.scheme == "https" else 80}
        ):
            return None
    except ValueError:
        return None
    video_id = ""
    if url.hostname == "youtu.be":
        video_id = url.path.removeprefix("/")
    elif url.hostname in {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"}:
        if url.path == "/watch":
            video_id = parse_qs(url.query, keep_blank_values=True).get("v", [""])[0]
        else:
            match = re.fullmatch(r"/(?:shorts|embed|live)/([^/]+)", url.path)
            if match:
                video_id = match[1]
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
        return f"https://www.youtube.com/watch?v={video_id}"
    return None


async def download_audio(url, bitrate, directory, client_factory):
    source = directory / "source.mp3"
    async with client_factory(timeout=None, follow_redirects=True) as client:
        async with client.stream(
            "POST", PROVIDER, headers={"X-Client-Name": "Edit Made Easy"},
            json={"url": url, "format": "mp3", "response": "file"},
        ) as upstream:
            if not upstream.is_success:
                message = "The download provider is unavailable. Please try again later."
                try:
                    problem = json.loads(await upstream.aread())
                    message = problem.get("error", {}).get("message") or message
                except (ValueError, AttributeError):
                    pass
                status = upstream.status_code
                retry = upstream.headers.get("retry-after", "")
                headers = {"Retry-After": retry} if re.fullmatch(r"[0-9]+", retry) else None
                raise HTTPException(status if status in {400, 422, 429, 503} else 502, message, headers)
            if "audio/mpeg" not in upstream.headers.get("content-type", ""):
                raise HTTPException(502, "The provider returned an invalid audio file.")
            size = 0
            with source.open("wb") as audio:
                async for chunk in upstream.aiter_bytes(64 * 1024):
                    size += len(chunk)
                    if size > 160 * MIB:
                        raise HTTPException(502, "Audio exceeds the 160 MB download limit.")
                    audio.write(chunk)
            if not size:
                raise HTTPException(502, "The provider returned an empty audio file.")
    if bitrate == 320:
        return source
    output = directory / "output.mp3"
    await worker("transcode", source=str(source), output=str(output), bitrate=bitrate)
    return output


def create_app(client_factory=httpx.AsyncClient):
    app = FastAPI(title="Edit Made Easy API", redirect_slashes=False)
    suite_lock = asyncio.Lock()
    download_lock = asyncio.Lock()
    capabilities_lock = asyncio.Lock()
    capabilities = None
    requests = []

    @app.exception_handler(StarletteHTTPException)
    async def api_error(request, error):
        message = error.detail
        if error.status_code == 405:
            message = "Use POST."
        elif error.status_code == 404 and message == "Not Found":
            message = "Not found."
        return JSONResponse(
            {"error": message}, status_code=error.status_code,
            headers={**NO_STORE, **(error.headers or {})},
        )

    async def get_capabilities():
        nonlocal capabilities
        async with capabilities_lock:
            if capabilities is None:
                capabilities = await worker("capabilities")
            return capabilities

    @app.get("/api/tools/capabilities")
    async def tool_capabilities():
        return JSONResponse(await get_capabilities(), headers=NO_STORE)

    @app.post("/api/tools/{group}/{tool_id}")
    async def process_tool(
        group: str, tool_id: str, request: Request, resources: Annotated[ExitStack, Depends(job_resources)]
    ):
        origin = request.headers.get("origin")
        if origin:
            try:
                parsed_origin = urlsplit(origin)
                same_origin = parsed_origin.netloc.lower() == request.headers.get("host", "").lower()
            except ValueError:
                same_origin = False
            if not same_origin:
                raise HTTPException(403, "Use the app on this server to process files.")
        key = f"{group}/{tool_id}"
        tool = TOOLS.get(key)
        if tool is None:
            raise HTTPException(404, "Unknown tool.")
        status = (await get_capabilities()).get(key, {})
        if not status.get("available"):
            raise HTTPException(503, status.get("reason") or "Tool unavailable.")
        if not request.headers.get("content-type", "").startswith("multipart/form-data;"):
            raise HTTPException(415, "Upload files as form data.")
        await reserve(suite_lock, resources, "Another file is processing. Please try again shortly.")
        directory = Path(resources.enter_context(TemporaryDirectory(prefix="editmadeeasy-tools-")))
        started = time.monotonic()
        try:
            upload = bounded_request(request, 102 * MIB, "Upload no more than 100 MB of files.")
            files, settings = await asyncio.wait_for(
                read_upload(upload, tool, directory), timeout=JOB_TIMEOUT
            )
            result = await run_until_disconnected(
                request, worker("tool", key=key, files=files, settings=settings, directory=str(directory)),
                JOB_TIMEOUT - (time.monotonic() - started),
            )
            path, format_name = Path(result["path"]), result["format"]
            if not 0 < path.stat().st_size <= 250 * MIB:
                raise ValueError(
                    "The output is empty or exceeds the 250 MB limit. "
                    "Choose smaller files or a shorter range."
                )
        except (asyncio.TimeoutError, ClientDisconnect) as error:
            raise HTTPException(504, "Processing timed out or was cancelled. Try a smaller file.") from error
        except (ValueError, OSError, RuntimeError) as error:
            message = str(error)
            if not re.match(
                r"^(Choose |Select |Enter |End |Fades |Archive |Encrypted |This document|"
                r"No tables|PDF |Scanned|The output)", message
            ):
                message = TOOL_ERROR
            raise HTTPException(422, message) from error
        return FileResponse(
            path, media_type=MIME.get(format_name, "application/octet-stream"),
            filename=f"{group}-{tool_id}.{format_name}",
            headers={**NO_STORE, "X-Content-Type-Options": "nosniff"},
        )

    @app.post("/api/youtube/audio")
    async def youtube_audio(request: Request, resources: Annotated[ExitStack, Depends(job_resources)]):
        if not request.headers.get("content-type", "").startswith("application/json"):
            raise HTTPException(415, "Send JSON.")
        try:
            data = await bounded_request(request, 4096, "Request is too large.").json()
        except (ValueError, ClientDisconnect) as error:
            raise HTTPException(400, "Enter a valid YouTube video URL and bitrate.") from error
        url = youtube_url(data.get("url")) if isinstance(data, dict) else None
        bitrate = data.get("bitrate") if isinstance(data, dict) else None
        if not url or type(bitrate) not in (int, float) or bitrate not in BITRATES:
            raise HTTPException(400, "Enter a valid YouTube video URL and supported bitrate.")
        bitrate = int(bitrate)
        now = time.monotonic()
        requests[:] = [stamp for stamp in requests if now - stamp < 600]
        if len(requests) >= 10:
            retry = str(max(1, math.ceil(requests[0] + 600 - now)))
            raise HTTPException(
                429, "Free download limit reached. Please try again later.", {"Retry-After": retry}
            )
        await reserve(download_lock, resources, "Another download is processing. Please try again shortly.")
        requests.append(now)
        directory = Path(resources.enter_context(TemporaryDirectory(prefix="editmadeeasy-youtube-")))
        try:
            audio = await run_until_disconnected(
                request, download_audio(url, bitrate, directory, client_factory), JOB_TIMEOUT
            )
        except asyncio.TimeoutError as error:
            raise HTTPException(504, "The download timed out. Please try again.") from error
        except httpx.HTTPError as error:
            raise HTTPException(502, "The download provider is unavailable. Please try again later.") from error
        except (ValueError, RuntimeError, OSError) as error:
            raise HTTPException(502, "Audio conversion failed. Please try again.") from error
        return FileResponse(
            audio, media_type="audio/mpeg", filename=f"youtube-{bitrate}kbps.mp3", headers=NO_STORE,
        )

    return app


async def read_upload(request, tool, directory):
    async with request.form(max_files=20, max_fields=20, max_part_size=64_000) as form:
        raw = form.get("settings")
        try:
            if not isinstance(raw, str) or len(raw) > 16_000:
                raise ValueError
            settings = json.loads(raw)
            if not isinstance(settings, dict):
                raise ValueError
        except ValueError as error:
            raise HTTPException(400, "Send valid files and settings.") from error

        uploads = form.getlist("files")
        if (
            any(not isinstance(file, UploadFile) or not file.size for file in uploads)
            or sum(file.size for file in uploads) > 100 * MIB
            or (tool["id"] != "text-to-speech" and not uploads)
            or (not tool.get("multiple") and len(uploads) > 1)
        ):
            raise HTTPException(400, "Choose the required non-empty files, up to 20 files and 100 MB total.")
        files = []
        for index, upload in enumerate(uploads):
            extension = Path(upload.filename or "").suffix[1:].lower()
            if not re.fullmatch(r"[a-z0-9]{1,8}", extension):
                raise ValueError("Choose a file with a supported filename extension.")
            path = directory / f"input-{index}.{extension}"
            with path.open("wb") as destination:
                while chunk := await upload.read(64 * 1024):
                    destination.write(chunk)
            files.append({"path": str(path), "extension": extension})
        return files, settings


app = create_app()

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("PORT") or 3001), workers=1)
