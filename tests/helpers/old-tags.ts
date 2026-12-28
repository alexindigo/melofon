// Files with tags that few programs write today, byte by byte. The bytes are
// made and read here, without the writer or a parser that Melofon uses.
import { Buffer } from 'node:buffer';

const latin1 = (text: string) => Buffer.from(text, 'latin1');
const uint32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value >>> 0);
  return bytes;
};
const syncSafe = (
  value: number,
) => [value >> 21 & 127, value >> 14 & 127, value >> 7 & 127, value & 127];

export type StoredFrame = [id: string, body: Uint8Array];
export const id3Text = (value: string) => latin1(`\0${value}`);

export function id3Tag(version: 2 | 3 | 4, frames: StoredFrame[]) {
  const body = Buffer.concat(frames.map(([id, data]) => {
    const length = data.length;
    if (version === 2) {
      return Buffer.concat([
        latin1(id),
        Buffer.from([length >> 16, length >> 8 & 255, length & 255]),
        data,
      ]);
    }
    const size = Buffer.alloc(6);
    if (version === 4) size.set(syncSafe(length));
    else size.writeUInt32BE(length);
    return Buffer.concat([latin1(id), size, data]);
  }));
  return Buffer.concat([
    latin1('ID3'),
    Buffer.from([version, 0, 0, ...syncSafe(body.length)]),
    body,
  ]);
}

export function apeTag(items: [key: string, value: string][]) {
  const body = Buffer.concat(items.map(([key, value]) => {
    const data = Buffer.from(value);
    return Buffer.concat([
      uint32(data.length),
      uint32(0),
      latin1(`${key}\0`),
      data,
    ]);
  }));
  const edge = (flags: number) =>
    Buffer.concat([
      latin1('APETAGEX'),
      uint32(2000),
      uint32(body.length + 32),
      uint32(items.length),
      uint32(flags),
      Buffer.alloc(8),
    ]);
  return Buffer.concat([edge(0xa0000000), body, edge(0x80000000)]);
}

/** What mp3gain leaves behind. */
export const gainItems: [string, string][] = [
  ['MP3GAIN_MINMAX', '089,197'],
  ['MP3GAIN_UNDO', '+003,+003,N'],
  ['REPLAYGAIN_TRACK_GAIN', '-3.450000 dB'],
];

/** The frames of the repository's own song, without any tag. */
export async function mpegAudio() {
  const song = Buffer.from(
    await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3',
    ),
  );
  const start = 10 + song[6] * 2097152 + song[7] * 16384 + song[8] * 128 +
    song[9];
  const tail = song.subarray(-128, -125).toString() === 'TAG' ? 128 : 0;
  return song.subarray(start, song.length - tail);
}

function riffChunk(id: string, data: Uint8Array) {
  return Buffer.concat([
    latin1(id),
    uint32(data.length),
    data,
    Buffer.alloc(data.length % 2),
  ]);
}

export function wavFile(chunks: [id: string, data: Uint8Array][] = []) {
  const samples = Buffer.alloc(44100);
  for (let at = 0; at < samples.length; at += 2) {
    samples.writeInt16LE(Math.round(Math.sin(at / 32) * 9000), at);
  }
  const format = Buffer.from([1, 0, 1, 0, ...Array(12).fill(0)]);
  format.writeUInt32LE(44100, 4);
  format.writeUInt32LE(88200, 8);
  format.writeUInt16LE(2, 12);
  format.writeUInt16LE(16, 14);
  const body = Buffer.concat([
    latin1('WAVE'),
    riffChunk('fmt ', format),
    riffChunk('data', samples),
    ...chunks.map(([id, data]) => riffChunk(id, data)),
  ]);
  return Buffer.concat([latin1('RIFF'), uint32(body.length), body]);
}

export function wavInfo(items: [id: string, value: string][]) {
  return Buffer.concat([
    latin1('INFO'),
    ...items.map(([id, value]) => riffChunk(id, Buffer.from(`${value}\0`))),
  ]);
}

const named = (version: 2 | 4): StoredFrame[] =>
  (version === 2 ? ['TT2', 'TP1', 'TAL'] : ['TIT2', 'TPE1', 'TALB']).map((
    id,
    at,
  ) => [id, id3Text(['Artist - Song', 'Artist', 'Album'][at])]);

/** A song with the same title, artist and album in every kind of file which
 * Melofon cannot save without loss. */
export async function oldTagFile(
  kind: 'ape' | 'id3v22' | 'chapters' | 'wav',
): Promise<{ extension: string; bytes: Uint8Array }> {
  const audio = await mpegAudio();
  if (kind === 'wav') {
    return {
      extension: 'wav',
      bytes: wavFile([[
        'LIST',
        wavInfo([['INAM', 'Artist - Song'], ['IART', 'Artist'], [
          'IPRD',
          'Album',
        ], ['ICMT', 'Comment']]),
      ]]),
    };
  }
  if (kind === 'id3v22') {
    return {
      extension: 'mp3',
      bytes: Buffer.concat([id3Tag(2, named(2)), audio]),
    };
  }
  if (kind === 'ape') {
    return {
      extension: 'mp3',
      bytes: Buffer.concat([id3Tag(4, named(4)), audio, apeTag(gainItems)]),
    };
  }
  const link = latin1('\0\0http://example.invalid');
  const chapter = Buffer.concat([
    latin1('ch1\0'),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 200]),
    Buffer.alloc(8, 255),
    id3Tag(4, [['WXXX', link]]).subarray(10),
  ]);
  return {
    extension: 'mp3',
    bytes: Buffer.concat([
      id3Tag(4, [...named(4), ['CHAP', chapter]]),
      audio,
    ]),
  };
}
