// Starting near the end of a file: everything still there is decoded from the
// exact frame, and a place behind the last sound is an empty, natural end.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { AV_NOPTS_VALUE, Demuxer } from 'node-av';
import { createMedia } from '../src/media.ts';

const SECONDS = 10;
const TOTAL = SECONDS * 44100;
const NOISE =
  `anoisesrc=d=${SECONDS}:c=pink:r=44100:a=0.3:s=7,aformat=channel_layouts=stereo`;
const QUIET_END = `anoisesrc=d=${SECONDS - 4}:c=pink:r=44100:a=0.3:s=7,` +
  'aformat=channel_layouts=stereo,apad=pad_dur=4';

const formats: Record<
  string,
  { args: string[]; sound?: string; left?: number[] }
> = {
  'FLAC.flac': { args: ['-c:a', 'flac'] },
  'FLAC-large-blocks.flac': {
    args: ['-c:a', 'flac', '-frame_size', '16384'],
  },
  // Almost every guess at a file position lands behind the last packet.
  'FLAC-largest-blocks-quiet-end.flac': {
    args: ['-c:a', 'flac', '-frame_size', '65535'],
    sound: QUIET_END,
  },
  'FLAC-in-Ogg.oga': { args: ['-c:a', 'flac', '-f', 'ogg'] },
  // Nearly all of it is on the last page, whose times are wrong after a seek.
  'FLAC-in-Ogg-long-page.oga': {
    args: ['-c:a', 'flac', '-page_duration', '20000000', '-f', 'ogg'],
    sound: `${NOISE.replace('d=10', 'd=70')},apad=pad_dur=20`,
    left: [872298, 818496, 806148],
  },
  'MP3.mp3': { args: ['-c:a', 'libmp3lame', '-b:a', '192k'] },
  // Its length can only be guessed, and the guess is longer than the sound.
  'AAC-guessed-length.aac': { args: ['-c:a', 'aac'] },
  'AAC.m4a': { args: ['-c:a', 'aac'] },
  'ALAC.m4a': { args: ['-c:a', 'alac'] },
  'Opus.opus': { args: ['-c:a', 'libopus'] },
  'Vorbis.ogg': { args: ['-c:a', 'libvorbis'] },
  'WAV.wav': { args: ['-c:a', 'pcm_s16le'] },
};

async function encoded(name: string, run: (path: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: 'end-place-' });
  try {
    const { args, sound = NOISE } = formats[name];
    const path = `${dir}/${name}`;
    const { success, stderr } = await new Deno.Command('ffmpeg', {
      args: ['-v', 'error', '-f', 'lavfi', '-i', sound, ...args, path],
    }).output();
    assert(success, new TextDecoder().decode(stderr));
    await run(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function decode(path: string, startFrame: bigint) {
  const pcm = await createMedia().decodePcm(path, { startFrame });
  assert(pcm, `nothing decodable from frame ${startFrame}`);
  const parts: Uint8Array[] = [];
  for await (const part of pcm) parts.push(part);
  assertEquals(pcm.eof, true);
  return new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
}

for (const name of Object.keys(formats)) {
  Deno.test(`a start near the end is frame-exact: ${name}`, () =>
    encoded(name, async (path) => {
      const whole = await decode(path, 0n);
      const frames = whole.length / 4;
      assert(frames >= TOTAL, 'the fixture has its full sound');
      const left = [
        frames - 1,
        ...(formats[name].left ?? []),
        88200,
        44100,
        22050,
        13000,
        12000,
        11000,
      ];
      left.push(10000, 9000, 5953, 4096, 1152, 441, 1, 0, -1, -900, -88200);
      for (const rest of left) {
        const start = frames - rest;
        const heard = await decode(path, BigInt(start));
        assertEquals(
          heard.length / 4,
          Math.max(0, rest),
          `${rest} frames before the end`,
        );
        if (rest > 0 && !/MP3|AAC|Opus|Vorbis/.test(name)) {
          assertEquals(heard, whole.slice(start * 4));
        }
      }
    }));
}

Deno.test('a place behind the end does not decode the whole file again', () =>
  encoded('MP3.mp3', async (path) => {
    const open = Object.getOwnPropertyDescriptor(Demuxer, 'open')!;
    let opens = 0;
    try {
      Object.defineProperty(Demuxer, 'open', {
        ...open,
        value(...args: unknown[]) {
          opens++;
          return Reflect.apply(open.value, Demuxer, args);
        },
      });
      assertEquals((await decode(path, BigInt(TOTAL + 900))).length, 0);
    } finally {
      Object.defineProperty(Demuxer, 'open', open);
    }
    assertEquals(opens, 1);
  }));

/** A WAV file whose data chunk is empty. */
async function withoutSound(path: string) {
  const { success } = await new Deno.Command('ffmpeg', {
    args: ['-v', 'error', '-f', 'lavfi', '-i', NOISE, '-t', '0.1', path],
  }).output();
  assert(success);
  const bytes = await Deno.readFile(path);
  const data = new TextDecoder('latin1').decode(bytes).indexOf('data');
  new DataView(bytes.buffer).setUint32(data + 4, 0, true);
  await Deno.writeFile(path, bytes.subarray(0, data + 8));
}

Deno.test('a start which is tried again from the beginning and finds no sound is a failure, not an end', () =>
  encoded('ALAC.m4a', async (path) => {
    const silent = `${path}.wav`;
    await withoutSound(silent);
    const open = Object.getOwnPropertyDescriptor(Demuxer, 'open')!;
    let opens = 0;
    try {
      Object.defineProperty(Demuxer, 'open', {
        ...open,
        async value(file: string, ...rest: unknown[]) {
          // By then the file is another one.
          const again = file === path && ++opens === 2;
          const input = await Reflect.apply(open.value, Demuxer, [
            again ? silent : file,
            ...rest,
          ]) as Demuxer;
          if (file !== path || again) return input;
          // Without its times nothing shows where the first attempt landed.
          const packets = input.packets.bind(input);
          input.packets = async function* (index) {
            for await (const packet of packets(index)) {
              if (packet) packet.pts = AV_NOPTS_VALUE;
              yield packet;
            }
          };
          return input;
        },
      });
      await assertRejects(
        () => decode(path, 44100n),
        Error,
        'No decodable audio',
      );
    } finally {
      Object.defineProperty(Demuxer, 'open', open);
    }
    assertEquals(opens, 2);
  }));

Deno.test('a file without any sound is a failure at every place, not an end', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'end-place-' });
  try {
    const path = `${dir}/silent.wav`;
    await withoutSound(path);
    await assertRejects(() => decode(path, 44100n), Error);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('damage before the place is a failure, not an end', () =>
  encoded('FLAC.flac', async (path) => {
    const bytes = await Deno.readFile(path);
    for (let i = bytes.length >> 1; i < bytes.length; i++) {
      bytes[i] = i * 31 % 251;
    }
    await Deno.writeFile(path, bytes);
    for (const second of [7, 9.75, 10, 12]) {
      await assertRejects(
        () => decode(path, BigInt(second * 44100)),
        Error,
      );
    }
  }));

for (const name of ['FLAC-large-blocks.flac', 'MP3.mp3']) {
  Deno.test(`a converted stream may start in the last second: ${name}`, () =>
    encoded(name, async (path) => {
      const converted = await createMedia().transcodeAudio(path, 'mp3', {
        startSeconds: SECONDS - 1,
      });
      assert(converted, 'the conversion starts');
      const out = `${path}.converted.mp3`;
      await Deno.writeFile(out, converted.stream);
      await converted.completion;
      const seconds = (await decode(out, 0n)).length / 176400;
      assert(seconds > 0.9 && seconds < 1.2, `${seconds} s of sound`);
    }));
}
