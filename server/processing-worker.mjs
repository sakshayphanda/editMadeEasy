import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import ffmpeg from 'ffmpeg-static';
import { catalog, capabilities, processTool } from './tool-processors.mjs';

export const bitrates = [
  8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 192, 224, 256, 320,
];

export async function transcode(input, output, bitrate, signal) {
  const sampleRate = bitrate < 32 ? 16000 : bitrate < 96 || bitrate === 144 ? 22050 : 44100;
  await new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      [
        '-nostdin',
        '-v',
        'error',
        '-i',
        input,
        '-vn',
        '-map_metadata',
        '-1',
        '-c:a',
        'libmp3lame',
        '-ar',
        String(sampleRate),
        '-ac',
        bitrate < 32 ? '1' : '2',
        '-b:a',
        `${bitrate}k`,
        '-y',
        output,
      ],
      { signal, stdio: 'ignore' },
    );
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('Audio conversion failed. Please try again.')),
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks));
  try {
    let result;
    if (input.action === 'capabilities') {
      result = await capabilities();
    } else if (input.action === 'tool') {
      const tool = catalog.find(({ group, id }) => input.key === `${group}/${id}`);
      result = await processTool(
        tool,
        input.files,
        input.settings,
        input.directory,
        new AbortController().signal,
      );
    } else if (input.action === 'transcode') {
      await transcode(input.source, input.output, input.bitrate);
    } else {
      throw new Error('Unknown worker action.');
    }
    console.log(JSON.stringify({ result }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
  }
}
