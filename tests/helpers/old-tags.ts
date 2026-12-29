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

/** Bytes make a binary item. */
export function apeTag(
  items: [key: string, value: string | Uint8Array][],
  header = true,
) {
  const body = Buffer.concat(items.map(([key, value]) => {
    const data = Buffer.from(value);
    return Buffer.concat([
      uint32(data.length),
      uint32(typeof value === 'string' ? 0 : 2),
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
  return header
    ? Buffer.concat([edge(0xa0000000), body, edge(0x80000000)])
    : Buffer.concat([body, edge(0)]);
}

/** What mp3gain leaves behind. */
export const gainItems: [string, string][] = [
  ['MP3GAIN_MINMAX', '089,197'],
  ['MP3GAIN_UNDO', '+003,+003,N'],
  ['REPLAYGAIN_TRACK_GAIN', '-3.450000 dB'],
];

/** Its two ends name different numbers of items, so nobody knows what is in it.
 * It stays refused, and is as long as the sound one. */
export function damagedApeTag() {
  const tag = Buffer.from(apeTag(gainItems));
  tag.writeUInt32LE(gainItems.length + 1, 16);
  return tag;
}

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

export function wavFile(
  chunks: [id: string, data: Uint8Array][] = [],
  length = 44100,
) {
  const samples = Buffer.alloc(length);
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
    const info = wavInfo([
      ['INAM', 'Artist - Song'],
      ['IART', 'Artist'],
      ['IPRD', 'Album'],
    ]);
    return {
      extension: 'wav',
      // Which of the two lists counts?
      bytes: wavFile([['LIST', info], ['LIST', info]]),
    };
  }
  if (kind === 'id3v22') {
    return {
      extension: 'mp3',
      bytes: Buffer.concat([
        id3Tag(2, [...named(2), ['CRM', latin1('owner\0\0secret')]]),
        audio,
      ]),
    };
  }
  if (kind === 'ape') {
    return {
      extension: 'mp3',
      bytes: Buffer.concat([id3Tag(4, named(4)), audio, damagedApeTag()]),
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

export const picture = (text: string) =>
  Buffer.concat([latin1('\0image/png\0\x03\0'), latin1(text)]);
const chapter = (version: 3 | 4, frames: StoredFrame[]) =>
  Buffer.concat([
    latin1('ch1\0'),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 200]),
    Buffer.alloc(8, 255),
    id3Tag(version, frames).subarray(10),
  ]);
export const legacyTrailer = () => {
  const tag = Buffer.alloc(128);
  tag.write('TAG');
  tag.write('Legacy title', 3);
  tag.write('Legacy artist', 33);
  tag[127] = 17;
  return tag;
};

/** Songs with every kind of tag structure that ever made a difference. More
 * audio makes a song too long to be copied whole for a trial. */
export async function tagStructures(repeatAudio = 1): Promise<
  Record<string, { extension: string; bytes: Uint8Array }>
> {
  const once = await mpegAudio();
  const audio = Buffer.concat(Array(repeatAudio).fill(once));
  const base = named(4);
  const extra: Record<string, StoredFrame[]> = {
    'only names': [],
    'ordinary frames': [
      ['TRCK', id3Text('3/12')],
      ['TPOS', id3Text('1/2')],
      ['TCON', id3Text('Rock')],
      ['TPE2', id3Text('Artist')],
      ['TCOM', id3Text('Composer')],
      ['TBPM', id3Text('120')],
      ['TCMP', id3Text('1')],
      ['TENC', id3Text('Encoder')],
      ['TSRC', id3Text('AABBC1234567')],
      ['TXXX', id3Text('REPLAYGAIN_TRACK_GAIN\0-3.45 dB')],
      ['COMM', latin1('\0eng\0Comment')],
      ['USLT', latin1('\0eng\0Words')],
      ['APIC', picture('old')],
      ['PRIV', latin1('owner\0data')],
      ['UFID', latin1('http://example.invalid\0id')],
      ['POPM', latin1('a@b\0\xc4\0\0\0\x05')],
    ],
    year: [['TYER', id3Text('1999')]],
    'recording time': [['TDRC', id3Text('1999')]],
    'recording time and year': [['TDRC', id3Text('1999')], [
      'TYER',
      id3Text('1999'),
    ]],
    'year and date': [['TYER', id3Text('1999')], ['TDAT', id3Text('0412')]],
    'numeric genre': [['TCON', id3Text('(17)Rock')]],
    'genre references': [['TCON', id3Text('(17)(18)Mine')]],
    'genre number': [['TCON', id3Text('17')]],
    'compilation that is no number': [['TCMP', id3Text('yes')]],
    'empty composer': [['TCOM', id3Text('')]],
    'several composers': [['TCOM', id3Text('One\0Two')]],
    'several pictures': [['APIC', picture('one')], [
      'APIC',
      Buffer.concat([latin1('\0image/png\0\x04back\0'), latin1('two')]),
    ]],
    'comments in two languages': [
      ['COMM', latin1('\0eng\0one')],
      ['COMM', latin1('\0deu\0zwei')],
    ],
    'custom fields that differ in case': [
      ['TXXX', id3Text('Mood\0a')],
      ['TXXX', id3Text('MOOD\0b')],
    ],
    links: [
      ['WOAR', latin1('http://example.invalid/1')],
      ['WOAR', latin1('http://example.invalid/2')],
    ],
    'one link': [['WXXX', latin1('\0d\0http://example.invalid')]],
    'old volume tables': [
      ['RVAD', latin1('\x03\x10\0\x10\0\x10')],
      ['EQUA', latin1('\x10\x80\x10\0\x10')],
    ],
    'size and recording dates': [
      ['TSIZ', id3Text('123')],
      ['TRDA', id3Text('May')],
    ],
    'unknown frame': [['XABC', latin1('\x11\0\xff ')]],
    'events, objects, disc': [
      ['ETCO', latin1('\x02\x02\0\0\0\x01')],
      ['GEOB', latin1('\0a/b\0f\0d\0data')],
      ['MCDI', latin1('cdtoc')],
    ],
    'timed words': [
      ['USLT', latin1('\0engDesc\0Words')],
      ['SYLT', latin1('\0eng\x02\x01\0Hi\0\0\0\0\x01')],
    ],
  };
  const result: Record<string, { extension: string; bytes: Uint8Array }> = {};
  const mp3 = (name: string, ...parts: Uint8Array[]) => {
    result[name] = { extension: 'mp3', bytes: Buffer.concat(parts) };
  };
  for (const version of [3, 4] as const) {
    for (const [name, frames] of Object.entries(extra)) {
      mp3(
        `ID3v2.${version}, ${name}`,
        id3Tag(version, [...base, ...frames]),
        audio,
      );
    }
    for (
      const [name, frames] of Object.entries({
        titles: [['TIT2', id3Text('One')]],
        pictures: [['APIC', picture('one')]],
        links: [['WXXX', latin1('\0\0http://example.invalid')]],
      } as Record<string, StoredFrame[]>)
    ) {
      mp3(
        `ID3v2.${version}, chapters with ${name}`,
        id3Tag(version, [...base, ['CHAP', chapter(version, frames)]]),
        audio,
      );
    }
    const flagged = Buffer.from(id3Tag(version, base));
    flagged[10 + 9] = version === 3 ? 0x20 : 0x40; // A grouped frame.
    mp3(`ID3v2.${version}, frame flags`, flagged, audio);
    const extended = Buffer.from(id3Tag(version, base));
    extended[5] = 0x40;
    mp3(`ID3v2.${version}, extended header that is none`, extended, audio);
  }
  const tag = id3Tag(4, base);
  const old = id3Tag(2, named(2));
  mp3('no tags', audio);
  mp3('ID3v1 only', audio, legacyTrailer());
  mp3('ID3v2.4 and ID3v1', tag, audio, legacyTrailer());
  mp3('ID3v2.2', old, audio);
  mp3(
    'ID3v2.2 with an encrypted part',
    id3Tag(2, [...named(2), ['CRM', latin1('owner\0\0secret')]]),
    audio,
  );
  mp3('ID3v2.2 and APE', old, audio, apeTag(gainItems));
  mp3('APE only', audio, apeTag([['Title', 'Artist - Song']]));
  mp3('ID3v2.4 and APE', tag, audio, apeTag(gainItems));
  mp3('ID3v2.4, APE and ID3v1', tag, audio, apeTag(gainItems), legacyTrailer());
  mp3('two ID3v2 tags', tag, id3Tag(4, [['TCOM', id3Text('Two')]]), audio);
  for (const version of [3, 4] as const) {
    const filled = Buffer.concat([id3Tag(version, base), Buffer.alloc(100)]);
    filled.set(syncSafe(filled.length - 10), 6);
    mp3(`ID3v2.${version}, empty space`, filled, audio);
    const left = Buffer.from(filled);
    left.write('left over', left.length - 30);
    mp3(`ID3v2.${version}, data in the empty space`, left, audio);
  }
  mp3('ID3v2.2 and ID3v2.4', old, tag, audio);
  mp3('ID3v2 at the end', tag, audio, id3Tag(4, [['TCOM', id3Text('Two')]]));
  mp3('junk behind the tag', tag, Buffer.alloc(300), audio);
  mp3('junk at the end', tag, audio, latin1('trailing data'));
  mp3(
    'Lyrics3',
    tag,
    audio,
    latin1('LYRICSBEGININD0000200LYR00005Words000028LYRICS200'),
    legacyTrailer(),
  );
  const cut = audio.subarray(0, audio.length - 150);
  mp3('last frame cut', tag, cut);
  mp3('last frame cut, ID3v1', tag, cut, legacyTrailer());
  mp3('last frame cut, APE', tag, cut, apeTag(gainItems));
  mp3('damaged APE', tag, audio, damagedApeTag());
  mp3('cut inside the tag', tag.subarray(0, 40));
  mp3(
    'tag size too large',
    (() => {
      const bytes = Buffer.concat([tag, audio.subarray(0, 4000)]);
      bytes.set([0, 1, 127, 127], 6);
      return bytes;
    })(),
  );
  mp3(
    'frame size too large',
    (() => {
      const bytes = Buffer.from(tag);
      bytes.set([0, 0, 127, 127], 14);
      return Buffer.concat([bytes, audio]);
    })(),
  );
  const flac = Buffer.from(
    await Deno.readFile('tests/fixtures/media/clip.flac'),
  );
  result.flac = { extension: 'flac', bytes: flac };
  result['flac with ID3v2 in front'] = {
    extension: 'flac',
    bytes: Buffer.concat([tag, flac]),
  };
  // A long one, of which a trial needs only a part.
  const metadata = (() => {
    let at = 4;
    for (let last = false; !last;) {
      last = flac[at] >= 128;
      at += 4 + flac.readUIntBE(at + 1, 3);
    }
    return at;
  })();
  const frames = flac.subarray(metadata);
  result['long flac with ID3v2 in front'] = {
    extension: 'flac',
    bytes: Buffer.concat([
      tag,
      flac,
      ...Array(Math.ceil(repeatAudio / 4)).fill(frames),
    ]),
  };
  // Its last comment has no value, which TagLib drops.
  const odd = (() => {
    const list = Buffer.concat([
      uint32(6),
      latin1('ripper'),
      uint32(2),
      uint32(10),
      latin1('TITLE=Song'),
      uint32(4),
      latin1('name'),
    ]);
    const head = Buffer.from([4 | 128, 0, 0, list.length]);
    return Buffer.concat([flac.subarray(0, 42), head, list, frames]);
  })();
  result['flac with a comment without a value'] = {
    extension: 'flac',
    bytes: odd,
  };
  result['flac with ID3v1 behind'] = {
    extension: 'flac',
    bytes: Buffer.concat([flac, legacyTrailer()]),
  };
  result.m4a = {
    extension: 'm4a',
    bytes: await Deno.readFile('tests/fixtures/media/clip.m4a'),
  };
  const wav = (...chunks: [string, Uint8Array][]) => ({
    extension: 'wav',
    bytes: wavFile(chunks, 44100 * repeatAudio),
  });
  const list = wavInfo([['INAM', 'Artist - Song'], ['ICMT', 'Comment']]);
  result.wav = wav();
  result['wav with INFO'] = wav(['LIST', list]);
  result['wav with ID3'] = wav(['id3 ', id3Tag(3, base)]);
  result['wav with ID3 and INFO'] = wav(['id3 ', id3Tag(3, base)], [
    'LIST',
    list,
  ]);
  result['wav with chapters'] = wav([
    'id3 ',
    id3Tag(4, [...base, [
      'CHAP',
      chapter(4, [['WXXX', latin1('\0\0http://example.invalid')]]),
    ]]),
  ]);
  result['wav with two INFO lists'] = await oldTagFile('wav');
  return result;
}
