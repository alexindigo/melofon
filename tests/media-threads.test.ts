import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { CodecContext, FilterGraph } from 'node-av';
import {
  animatedImage,
  createMedia,
  imagePixels,
  type Media,
  playlistImage,
  resizeImage,
} from '../src/media.ts';
import { videoFixture } from './helpers/video-fixture.ts';

const RATE = 44100;
const FRAME_BYTES = 4;

async function ffmpeg(args: string[], stdin?: Uint8Array) {
  const child = new Deno.Command('ffmpeg', {
    args: ['-v', 'error', '-y', ...args],
    stdin: stdin ? 'piped' : 'null',
    stdout: 'null',
    stderr: 'piped',
  }).spawn();
  if (stdin) {
    const writer = child.stdin.getWriter();
    await writer.write(stdin);
    await writer.close();
  }
  const result = await child.output();
  assert(result.success, new TextDecoder().decode(result.stderr));
}

/** Samples which differ everywhere, so a wrong frame cannot look right. */
function knownPcm(frames: number) {
  const samples = new Int16Array(frames * 2);
  let value = 1;
  for (let i = 0; i < samples.length; i++) {
    value = Math.imul(value, 1103515245) + 12345 | 0;
    samples[i] = value >> 16;
  }
  return new Uint8Array(samples.buffer);
}

async function encodeSong(path: string, pcm: Uint8Array) {
  const input = `-f s16le -ar ${RATE} -ac 2 -i pipe:0`.split(' ');
  await ffmpeg([...input, path], pcm);
}

async function collect(stream: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function transcode(
  media: Media,
  song: string,
  format: string,
  sampleRate?: number,
) {
  const result = await media.transcodeAudio(song, format, { sampleRate });
  assert(result);
  await collect(result.stream);
  await result.completion;
}

async function readStream(media: Media, path: string) {
  const size = { width: 160, height: 90 };
  const result = await media.transcodeVideo(path, size);
  assert(result);
  assert((await collect(result.stream)).length > 0);
  await result.completion;
}

async function readHls(media: Media, path: string, cache: string) {
  const view = await media.hls(path, cache, { kbps: 100 });
  assert(view);
  try {
    for (let i = 0; i < view.segments.length; i++) {
      const segment = await view.segment(i);
      assert(segment);
      await collect(segment);
    }
  } finally {
    await view.release();
  }
}

/** FFmpeg and node-av name their song threads; Deno's own pool is not counted. */
function mediaThreads() {
  const names: string[] = [];
  for (const task of Deno.readDirSync('/proc/self/task')) {
    try {
      const name = Deno.readTextFileSync(`/proc/self/task/${task.name}/comm`);
      if (name.startsWith('av')) names.push(name.trim());
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return names;
}

/** How many threads every codec and filter graph really works with. A graph
 * starts its threads with its first filter; later settings change nothing. */
async function recordThreads(work: () => Promise<unknown>) {
  const opened: { name: string; threads: number }[] = [];
  const open = CodecContext.prototype.open2;
  const create = FilterGraph.prototype.createFilter;
  CodecContext.prototype.open2 = async function (...args) {
    const result = await open.apply(this, args);
    const [codec] = args;
    const use = codec?.isDecoder() ? 'decoder' : 'encoder';
    opened.push({
      name: `${codec?.name} ${use}`,
      threads: this.threadCount,
    });
    return result;
  };
  FilterGraph.prototype.createFilter = function (...args) {
    const filter = create.apply(this, args);
    opened.push({ name: `${args[0].name} filter`, threads: this.nbThreads });
    return filter;
  };
  try {
    await work();
  } finally {
    CodecContext.prototype.open2 = open;
    FilterGraph.prototype.createFilter = create;
  }
  return opened;
}

Deno.test('several open songs take one reader thread each, whatever the processor offers', async () => {
  const directory = await Deno.makeTempDir({ prefix: 'media-threads-' });
  const media = createMedia();
  const open = [];
  try {
    for (const name of ['song.flac', 'song.m4a']) {
      await ffmpeg([
        ...`-f lavfi -i sine=440:r=${RATE}:d=20 -ac 2`.split(' '),
        ...(name === 'song.m4a' ? ['-c:a', 'alac'] : []),
        `${directory}/${name}`,
      ]);
    }
    const before = mediaThreads();
    for (const name of ['song.flac', 'song.flac', 'song.m4a', 'song.flac']) {
      const pcm = await media.decodePcm(`${directory}/${name}`);
      assert(pcm);
      open.push(pcm);
      for (let i = 0; i < 20; i++) assert(!(await pcm.next()).done);
    }
    const names = mediaThreads();
    assertEquals(names.length - before.length, open.length, names.join());
  } finally {
    for (const pcm of open) await pcm.return();
    await media.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('a FLAC decodes to exactly its samples, from the start and after a seek', async () => {
  const directory = await Deno.makeTempDir({ prefix: 'media-exact-' });
  const media = createMedia();
  try {
    const pcm = knownPcm(RATE * 12 + 353);
    await encodeSong(`${directory}/song.flac`, pcm);
    for (const startFrame of [0n, 1n, 4097n, 300001n]) {
      const decoded = await media.decodePcm(`${directory}/song.flac`, {
        startFrame,
      });
      assert(decoded);
      const expected = pcm.subarray(Number(startFrame) * FRAME_BYTES);
      const actual = await collect(decoded);
      assertEquals(actual.length, expected.length, `from ${startFrame}`);
      assertEquals(Buffer.compare(actual, expected), 0, `from ${startFrame}`);
    }
  } finally {
    await media.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('songs, listener streams and pictures use one thread for every codec and filter', async () => {
  const directory = await Deno.makeTempDir({ prefix: 'media-codecs-' });
  const media = createMedia();
  try {
    await encodeSong(`${directory}/song.flac`, knownPcm(RATE * 2));
    const pattern = 'testsrc2=s=320x320:r=4:d=1';
    for (const name of ['cover.jpg', 'cover.png']) {
      await ffmpeg(
        `-f lavfi -i ${pattern} -frames:v 1 ${directory}/${name}`.split(' '),
      );
    }
    await ffmpeg(`-f lavfi -i ${pattern} ${directory}/cover.gif`.split(' '));
    const [jpeg, png, gif] = await Promise.all(
      ['cover.jpg', 'cover.png', 'cover.gif'].map((name) =>
        Deno.readFile(`${directory}/${name}`)
      ),
    );
    const song = `${directory}/song.flac`;
    const cases: [string, () => Promise<unknown>][] = [
      ['song', async () => await collect((await media.decodePcm(song))!)],
      ['mp3 stream', () => transcode(media, song, 'mp3')],
      ['converted stream', () => transcode(media, song, 'mp3', 48000)],
      ['ogg stream', () => transcode(media, song, 'ogg')],
      ['small jpeg', () => resizeImage(png, 100, 100, 'jpeg', 75)],
      ['small png', () => resizeImage(jpeg, 100, 100, 'png', 75)],
      ['pixels', () => imagePixels(png, 16, 16)],
      ['playlist cover', () => playlistImage([jpeg, png], 100)],
      ['animated cover', () => animatedImage(gif, 100, 75)],
    ];
    for (const [name, work] of cases) {
      const opened = await recordThreads(work);
      assert(opened.length > 0, name);
      const expected = opened.map((row) => ({ ...row, threads: 1 }));
      assertEquals(opened, expected, name);
    }
  } finally {
    await media.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('a converted video uses two threads to scale and to encode, and one for its sound', async () => {
  const directory = await Deno.makeTempDir({ prefix: 'media-video-' });
  const media = createMedia();
  try {
    const path = `${directory}/film.mp4`;
    await videoFixture(path, 320, 180, 1, 25, 'h264');
    const sound = { 'aac decoder': 1, 'aac encoder': 1 };
    const graphs = { 'abuffer filter': 1, 'abuffersink filter': 1 };
    const picture = { 'buffersink filter': 2, 'libx264 encoder': 2 };
    for (
      const [name, work, expected] of [
        ['stream', () => readStream(media, path), {
          ...sound,
          ...graphs,
          ...picture,
        }],
        ['hls', () => readHls(media, path, `${directory}/hls`), {
          ...sound,
          'libx264 encoder': 2,
        }],
      ] as const
    ) {
      const seen: Record<string, number> = {};
      for (const { name, threads } of await recordThreads(work)) {
        // Decoding a film may take what the processor offers.
        if (name === 'h264 decoder') continue;
        assert(seen[name] === undefined || seen[name] === threads, name);
        seen[name] = threads;
      }
      assertEquals(seen, expected, name);
    }
  } finally {
    await media.close();
    await Deno.remove(directory, { recursive: true });
  }
});
