import { wavFile } from './old-tags.ts';
import { TagLib } from 'taglib-wasm';
import { Buffer } from 'node:buffer';
import { createMedia } from '../../src/media.ts';
import { writeTags } from '../../src/tags.ts';

const MP3 =
  'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3';
let instance: Promise<TagLib> | undefined;

/** Actual v2.3 encodings and sizes, not a v2.4 tag with its header relabeled. */
export async function olderMp3(
  path: string,
  options: {
    artist?: string;
    genre?: string;
    encoding?: 'latin1' | 'utf16';
    legacy?: boolean;
    extra?: [string, string][];
    /** Frames as stored: ID, body and the second flag byte. */
    raw?: [string, Uint8Array, number?][];
  } = {},
) {
  const encode = (text: string) =>
    options.encoding === 'latin1'
      ? Buffer.from(text, 'latin1')
      : Buffer.concat([Buffer.from([255, 254]), Buffer.from(text, 'utf16le')]);
  const text = (value: string) =>
    Buffer.concat([
      Buffer.from([options.encoding === 'latin1' ? 0 : 1]),
      encode(value),
    ]);
  const described = (lang: string, description: string, value: string) =>
    Buffer.concat([
      Buffer.from([options.encoding === 'latin1' ? 0 : 1]),
      Buffer.from(lang),
      encode(`${description}\0`),
      encode(value),
    ]);
  const frames: [string, Uint8Array, number?][] = [
    ['TIT2', text('Artist - Song')],
    ['TPE1', text(options.artist ?? 'AC/DC')],
    ['TALB', text('Album')],
    ['TPE2', text('Album Artist')],
    ['TCON', text(options.genre ?? 'Rock/Pop')],
    ['TRCK', text('3/12')],
    ['TPOS', text('1/2')],
    ['COMM', described('eng', 'Note', 'Keep comment')],
    ['USLT', described('fra', 'Paroles', 'Keep words')],
    ['TXXX', text('Keep:custom\0Keep/value')],
    ...(options.extra ?? []).map(([id, value]): [string, Uint8Array] => [
      id,
      text(value),
    ]),
  ];
  frames.push(...options.raw ?? []);
  const picture = await Deno.readFile(
    'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
  );
  frames.push([
    'APIC',
    Buffer.concat([
      Buffer.from([0]),
      Buffer.from('image/jpeg\0\x03\0'),
      picture,
    ]),
  ]);
  const bodies = frames.map(([id, data, flags = 0]) => {
    const header = Buffer.alloc(10);
    header.write(id);
    header.writeUInt32BE(data.length, 4);
    header[9] = flags;
    return Buffer.concat([header, data]);
  });
  const size = bodies.reduce((n, frame) => n + frame.length, 0);
  const original = Buffer.from(await Deno.readFile(MP3));
  const start = 10 + original[6] * 2097152 + original[7] * 16384 +
    original[8] * 128 + original[9];
  const end = original.subarray(-128, -125).toString() === 'TAG'
    ? original.length - 128
    : original.length;
  const legacy = Buffer.alloc(options.legacy ? 128 : 0);
  if (options.legacy) {
    legacy.write('TAG');
    legacy.write('Legacy title', 3);
    legacy.write('Legacy artist', 33);
    legacy.write('Legacy album', 63);
    legacy.write('1991', 93);
    legacy.write('Legacy comment', 97);
    legacy[126] = 3;
    legacy[127] = 17;
  }
  await Deno.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
  await Deno.writeFile(
    path,
    Buffer.concat([
      Buffer.from([
        73,
        68,
        51,
        3,
        0,
        0,
        size >> 21 & 127,
        size >> 14 & 127,
        size >> 7 & 127,
        size & 127,
      ]),
      ...bodies,
      original.subarray(start, end),
      legacy,
    ]),
  );
}

/** Repository/generated audio only. Nonempty native properties exercise the
 * real dependency, independently of the production text-edit implementation. */
export async function textFixture(
  path: string,
  variant: string,
  missingAlbumArtists = false,
) {
  const format = variant.startsWith('mp3') ? 'mp3' : variant;
  await Deno.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
  if (format === 'ogg' || format === 'opus') {
    const result = (await createMedia().transcodeAudio(MP3, format))!;
    await Deno.writeFile(
      path,
      new Uint8Array(await new Response(result.stream).arrayBuffer()),
    );
  } else if (format === 'wav') await Deno.writeFile(path, wavFile());
  else {await Deno.copyFile(
      format === 'mp3' ? MP3 : `tests/fixtures/media/clip.${format}`,
      path,
    );}
  const lib = await (instance ??= TagLib.initialize({ forceWasmType: 'wasi' }));
  {
    using file = await lib.open(path);
    file.setProperties({
      ...file.properties(),
      title: [' Artist - Song '],
      artist: [' Artist ', 'Guest'],
      album: [' Old album '],
      albumArtist: missingAlbumArtists ? [] : [' Album Artist ', 'Guest'],
      genre: ['Entertainment'],
      trackNumber: ['4/12'],
      discNumber: ['2/3'],
      comment: ['Keep comment'],
      'KEEP:UNKNOWN': ['Keep custom property'],
    });
    if (format === 'mp3') {
      file.setId3v2Frames('XABC', [new Uint8Array([17, 0, 255, 32])]);
    }
    await file.saveToFile(path);
  }
  await writeTags(path, {
    picture: {
      bytes: await Deno.readFile(
        'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
      ),
      mime: 'image/jpeg',
    },
    lyrics: { text: 'Keep these words', lang: 'eng' },
  });
  if (variant === 'mp3-v23') await id3v23(path);
  if (variant === 'mp3-v1' || variant === 'mp3-dual') {
    const bytes = Buffer.from(await Deno.readFile(path));
    const end = 10 + bytes[6] * 2097152 + bytes[7] * 16384 + bytes[8] * 128 +
      bytes[9];
    const tag = Buffer.alloc(128);
    tag.write('TAG');
    tag.write(' Legacy title ', 3);
    tag.write(' Legacy artist ', 33);
    tag.write(' Legacy album ', 63);
    tag.write('1991', 93);
    tag.write('Keep legacy comment', 97);
    tag[126] = 4;
    tag[127] = 17;
    const start = variant === 'mp3-v1' ? end : 0;
    const tail = bytes.subarray(-128, -125).toString() === 'TAG' ? 128 : 0;
    await Deno.writeFile(
      path,
      Buffer.concat([bytes.subarray(start, bytes.length - tail), tag]),
    );
  }
}

export async function id3v23(path: string) {
  const input = Buffer.from(await Deno.readFile(path));
  const end = 10 + input[6] * 2097152 + input[7] * 16384 + input[8] * 128 +
    input[9];
  for (let at = 10; at + 10 <= end;) {
    const length = input[at + 4] * 2097152 + input[at + 5] * 16384 +
      input[at + 6] * 128 + input[at + 7];
    if (!length) break;
    input.writeUInt32BE(length, at + 4);
    at += 10 + length;
  }
  input[3] = 3;
  await Deno.writeFile(path, input);
}
