import { assert, assertEquals } from '@std/assert';
import { parseBuffer } from 'music-metadata';
import { Buffer } from 'node:buffer';
import {
  convertId3v24TagToV23,
  downgradeMp3Id3v23,
  isId3v24,
} from '../src/id3v23.ts';

const album = 'tests/fixtures/library/Fixture Artist/Fixture Album';

function sizeBytes(size: number) {
  return Uint8Array.of(
    size >>> 21,
    (size >>> 14) & 127,
    (size >>> 7) & 127,
    size & 127,
  );
}

function frame(id: string, body: Uint8Array, flags = 0) {
  return Buffer.concat([
    Buffer.from(id),
    sizeBytes(body.length),
    Uint8Array.of(0, flags),
    body,
  ]);
}

function tag(payload: Uint8Array, flags = 0) {
  const fields = Buffer.concat([
    Uint8Array.of(4, 0, flags),
    sizeBytes(payload.length),
  ]);
  return Buffer.concat([
    Buffer.from('ID3'),
    fields,
    payload,
    ...(flags & 0x10 ? [Buffer.from('3DI'), fields] : []),
  ]);
}

function utf8(text: string) {
  return Buffer.concat([Uint8Array.of(3), Buffer.from(text)]);
}

function utf16be(text: string) {
  return Buffer.from(text, 'utf16le').swap16();
}

function v23Frame(tag: Uint8Array, id: string) {
  const bytes = Buffer.from(tag);
  for (let at = 10; at + 10 <= bytes.length;) {
    const start = at + 10;
    const end = start + bytes.readUInt32BE(at + 4);
    if (bytes.toString('ascii', at, at + 4) === id) {
      return bytes.subarray(start, end);
    }
    at = end;
  }
  throw new Error(`Missing ${id} frame`);
}

async function fixtureAudio() {
  const bytes = await Deno.readFile(`${album}/01 - First Song.mp3`);
  const size = bytes[6] * 2097152 + bytes[7] * 16384 + bytes[8] * 128 +
    bytes[9];
  return bytes.subarray(10 + size);
}

Deno.test('ID3 downgrade keeps standard tags and the original MPEG bytes', async () => {
  const audio = await fixtureAudio();
  const picture = await Deno.readFile(`${album}/cover.jpg`);
  const apic = Buffer.concat([
    Buffer.from('\x03image/jpeg\0\x03Café\0'),
    picture,
  ]);
  const source = tag(Buffer.concat([
    frame('TIT2', utf8('Café 🌍')),
    frame('TPE1', utf8('A\0B\0\0')),
    frame('TPE2', Buffer.from('\0Café\0Other\0', 'latin1')),
    frame('TALB', Buffer.concat([Uint8Array.of(2), utf16be('Альбом\0Suite')])),
    frame(
      'TCON',
      Buffer.concat([
        Uint8Array.of(1, 0xfe, 0xff),
        utf16be('Rock\0\uFEFFPop\0'),
      ]),
    ),
    frame('TRCK', utf8('4/6')),
    frame('TPOS', utf8('2/3')),
    frame('TDRC', utf8('2024-05-19T04:03:02')),
    frame('COMM', utf8('engnote\0A comment')),
    frame('USLT', utf8('russource\0Привет\nSecond')),
    frame(
      'SYLT',
      Buffer.concat([
        Buffer.from('\x03rus\x02\x01source\0Привет\0'),
        Uint8Array.of(0, 0, 4, 210),
        Buffer.from('Second\0'),
        Uint8Array.of(0, 0, 9, 41),
      ]),
    ),
    frame('APIC', apic),
    frame('TXXX', utf8('Key\0value\0other\0')),
    new Uint8Array(8),
  ]));
  const input = Buffer.concat([source, audio]);
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/song.MP3`;
    await Deno.writeFile(path, input);
    assert(isId3v24(input));
    const result = await downgradeMp3Id3v23(path);
    assert(result);
    assertEquals(result.audioOffset, source.length);
    assertEquals(result.header, convertId3v24TagToV23(source));
    const output = Buffer.concat([
      result.header,
      input.subarray(result.audioOffset),
    ]);
    assertEquals(output.length, result.totalBytes);
    assertEquals(
      output.subarray(result.header.length),
      input.subarray(source.length),
    );
    assertEquals(await Deno.readFile(path), new Uint8Array(input));

    const parsed = await parseBuffer(output, 'audio/mpeg');
    assert(parsed.format.tagTypes.includes('ID3v2.3'));
    assert(!parsed.format.tagTypes.includes('ID3v2.4'));
    assertEquals(parsed.common.title, 'Café 🌍');
    // music-metadata splits v2.3 TPE1 on slash, exposing the first artist
    // as common.artist. Check both parsed artists and the wire separator.
    assertEquals(parsed.common.artist, 'A');
    assertEquals(parsed.common.artists, ['A', 'B']);
    assertEquals(
      v23Frame(result.header, 'TPE1'),
      Buffer.concat([
        Uint8Array.of(1, 0xff, 0xfe),
        Buffer.from('A / B', 'utf16le'),
      ]),
    );
    assertEquals(parsed.common.albumartist, 'Café / Other');
    assertEquals(parsed.common.album, 'Альбом / Suite');
    assertEquals(parsed.common.genre, ['Rock', 'Pop']);
    assertEquals(parsed.common.track, { no: 4, of: 6 });
    assertEquals(parsed.common.disk, { no: 2, of: 3 });
    assertEquals(parsed.common.year, 2024);
    assertEquals(parsed.common.picture?.[0]?.data, picture);
    assertEquals(parsed.common.picture?.[0]?.description, 'Café');
    const native = new Map(
      parsed.native['ID3v2.3'].map(({ id, value }) => [id, value]),
    );
    assertEquals(native.get('TYER'), '2024');
    assertEquals(native.get('TDAT'), '1905');
    assertEquals(native.get('COMM'), {
      language: 'eng',
      descriptor: 'note',
      text: 'A comment',
    });
    assertEquals(native.get('USLT'), {
      language: 'rus',
      descriptor: 'source',
      text: 'Привет\nSecond',
    });
    const synced = native.get('SYLT') as { syncText: unknown };
    assertEquals(synced?.syncText, [
      { text: 'Привет', timestamp: 1234 },
      { text: 'Second', timestamp: 2345 },
    ]);
    assertEquals(
      parsed.native['ID3v2.3'].filter(({ id }) => id === 'TXXX:Key').map((
        { value },
      ) => value),
      ['value', 'other'],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('ID3 downgrade resolves stored frame boundaries before decoding unsync and DLI', async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (const flags of [0x50, 0xd0]) {
      const source = tag(
        Buffer.concat([
          Uint8Array.of(0, 0, 0, 6, 1, 0), // Extended header.
          frame(
            'TIT2',
            Buffer.concat([
              Uint8Array.of(1), // Group id.
              sizeBytes(4),
              Uint8Array.of(0, 0xff, 0, 0xe1, 0),
            ]),
            flags & 0x80 ? 0x41 : 0x43,
          ),
          frame('TALB', Uint8Array.of(4, 12, 13), 0x04), // Encrypted.
          frame('TCON', Uint8Array.of(0, 0, 0, 1, 0, 1), 0x09), // Compressed.
          frame('TDRC', utf8('1998')),
          frame(
            'PRIV',
            Buffer.concat([
              Buffer.from('owner\0'),
              flags & 0x80
                ? Uint8Array.of(0xff, 0, 0, 1)
                : Uint8Array.of(0xff, 0, 1),
            ]),
          ),
        ]),
        flags,
      );
      const audio = await fixtureAudio();
      const path = `${dir}/song.mp3`;
      await Deno.writeFile(path, Buffer.concat([source, audio]));
      const converted = await downgradeMp3Id3v23(path);
      assert(converted);
      assertEquals(converted.audioOffset, source.length);
      assertEquals(converted.header[5], 0);
      const output = Buffer.concat([converted.header, audio]);
      const { common, native } = await parseBuffer(output, 'audio/mpeg');
      assertEquals(common.title, 'ÿá');
      assertEquals(common.album, undefined);
      assertEquals(common.genre, undefined);
      assertEquals(common.year, 1998);
      const frames = native['ID3v2.3'];
      assert(!frames.some(({ id }) => id === 'TDAT'));
      assertEquals(frames.find(({ id }) => id === 'PRIV')?.value, {
        owner_identifier: 'owner',
        data: Uint8Array.of(0xff, 0, 1),
      });
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('ID3 downgrade passes other formats, versions and truncated v2.4 through', async () => {
  // The file need not exist to rule out formats that cannot be converted.
  assertEquals(await downgradeMp3Id3v23('not-opened.flac'), null);
  const dir = await Deno.makeTempDir();
  try {
    const original = tag(frame('TIT2', utf8('title')));
    const converted = convertId3v24TagToV23(original);
    assert(converted);
    const v22 = Buffer.from(original);
    v22[3] = 2;
    const footer = tag(frame('TIT2', utf8('title')), 0x10);
    footer[footer.length - 10] = 0;
    const shortFrame = tag(frame('TIT2', utf8('title')).subarray(0, 12));
    const shortExtendedHeader = tag(Uint8Array.of(0, 0, 0, 5, 1), 0x40);
    const path = `${dir}/song.mp3`;
    for (
      const bytes of [
        converted,
        v22,
        await fixtureAudio(),
        original.subarray(0, -1),
        shortFrame,
        shortExtendedHeader,
        footer,
      ]
    ) {
      await Deno.writeFile(path, bytes);
      assertEquals(await downgradeMp3Id3v23(path), null);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
