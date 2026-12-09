import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ffmpeg from 'ffmpeg-static';
import { bitrates, transcode } from './processing-worker.mjs';

test('every selectable bitrate produces audible MP3 with the requested bitrate', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'youtube-encode-test-'));
  try {
    const source = join(directory, 'source.wav');
    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-ac',
      '2',
      source,
    ]);
    for (const rate of bitrates) {
      const output = join(directory, `${rate}.mp3`);
      await transcode(source, output, rate, new AbortController().signal);
      const mp3 = await readFile(output);
      // Skip the ID3 tag, then read the first MPEG audio frame's bitrate index.
      let offset = 0;
      if (mp3.toString('ascii', 0, 3) === 'ID3')
        offset =
          10 +
          ((mp3[6] & 127) << 21) +
          ((mp3[7] & 127) << 14) +
          ((mp3[8] & 127) << 7) +
          (mp3[9] & 127);
      assert.equal(mp3[offset], 255, `${rate}: MPEG frame`);
      const mpeg1 = ((mp3[offset + 1] >> 3) & 3) === 3;
      const table = mpeg1
        ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
        : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
      // FFmpeg's first frame holds Xing metadata and may use a larger bitrate.
      const sampleRate = [44100, 48000, 32000][(mp3[offset + 2] >> 2) & 3] / (mpeg1 ? 1 : 2);
      const firstRate = table[mp3[offset + 2] >> 4];
      offset +=
        Math.floor(((mpeg1 ? 144000 : 72000) * firstRate) / sampleRate) +
        ((mp3[offset + 2] >> 1) & 1);
      assert.equal(mp3[offset], 255, `${rate}: audio frame`);
      assert.equal(table[mp3[offset + 2] >> 4], rate);
      const pcm = execFileSync(ffmpeg, [
        '-v',
        'error',
        '-i',
        output,
        '-f',
        's16le',
        '-ac',
        '1',
        'pipe:1',
      ]);
      let energy = 0;
      for (let i = 0; i < pcm.length; i += 2) energy += pcm.readInt16LE(i) ** 2;
      assert.ok(Math.sqrt(energy / (pcm.length / 2)) > 100, `${rate}: output must not be silent`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
