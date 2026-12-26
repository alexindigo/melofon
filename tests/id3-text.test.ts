import { assertEquals, assertNotEquals, assertThrows } from '@std/assert';
import { Buffer } from 'node:buffer';
import {
  canonicalId3Text,
  id3CommonKeys,
  id3TagSize,
  id3TextValues,
  storedId3Structure,
  storedId3Text,
} from '../src/id3-text.ts';

Deno.test('ID3 common projections are replaced only by their stored frame', () => {
  assertEquals(id3CommonKeys({ id: 'TPE1', values: ['AC/DC'] }), [
    'artist',
    'artists',
  ]);
  assertEquals(id3CommonKeys({ id: 'TXXX', values: ['Artists', 'A/B'] }), [
    'artist',
    'artists',
  ]);
  assertEquals(
    id3CommonKeys({ id: 'TXXX', values: ['Keep:custom', 'A/B'] }),
    [],
  );
  assertEquals(id3CommonKeys({ id: 'TRCK', values: ['3/12'] }), []);
});

Deno.test('ID3 stored text preserves slash, whitespace, value count and order across encodings', () => {
  assertEquals(id3TextValues(Buffer.from(' AC/DC \0Guest', 'latin1'), 0), [
    ' AC/DC ',
    'Guest',
  ]);
  assertEquals(id3TextValues(Buffer.from(' AC/DC \0Guest'), 3), [
    ' AC/DC ',
    'Guest',
  ]);
  assertEquals(id3TextValues(Buffer.from('AC/DC\0', 'latin1'), 0), [
    'AC/DC',
    '',
  ]);
  assertEquals(
    id3TextValues(
      Buffer.concat([
        Buffer.from([255, 254]),
        Buffer.from('AC/DC\0Guest', 'utf16le'),
      ]),
      1,
    ),
    ['AC/DC', 'Guest'],
  );
  assertEquals(
    id3TextValues(Buffer.from([254, 255, 0, 65, 0, 0, 254, 255, 0, 66]), 1),
    ['A', 'B'],
  );
  assertEquals(id3TextValues(Buffer.from([0, 65, 0, 0, 0, 66]), 2), ['A', 'B']);
  assertThrows(() => id3TextValues(new Uint8Array([0]), 2));
  assertThrows(() => id3TextValues(new Uint8Array([255]), 3));
  assertThrows(() => id3TextValues(new Uint8Array(), 9));
});

Deno.test('ID3 stored frame boundaries and languages are not parser display projections', () => {
  const data = Buffer.from('\x03engDescription\0Words');
  const frame = Buffer.alloc(10);
  frame.write('COMM');
  frame.writeUInt32BE(data.length, 4);
  const tag = Buffer.concat([
    Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, 10 + data.length]),
    frame,
    data,
  ]);
  assertEquals(id3TagSize(tag), tag.length);
  assertEquals(storedId3Text(tag), [{
    id: 'COMM',
    values: ['Description', 'Words'],
    language: 'eng',
  }]);
  const terminated = Buffer.concat([tag, Buffer.from([0])]);
  terminated[9]++;
  terminated.writeUInt32BE(data.length + 1, 14);
  assertEquals(storedId3Text(terminated), storedId3Text(tag));
  const empty = Buffer.concat([
    Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 13]),
    Buffer.from('TPE1\0\0\0\x03\0\0\x03A\0'),
  ]);
  assertEquals(storedId3Text(empty), [{ id: 'TPE1', values: ['A'] }]);
  const internal = Buffer.concat([empty, Buffer.from([0])]);
  internal[9]++;
  internal[17]++;
  assertEquals(storedId3Text(internal), [{ id: 'TPE1', values: ['A', ''] }]);
  assertEquals(id3TagSize(new Uint8Array()), undefined);
  assertThrows(() => storedId3Text(tag.subarray(0, tag.length - 1)));
  const bad = tag.slice();
  bad[19] = 128;
  assertThrows(() => storedId3Text(bad));
});

Deno.test('ID3 description-only TXXX keeps the same text when its terminator is added', () => {
  function textFrame(text: string) {
    const body = Buffer.concat([Buffer.from([3]), Buffer.from(text)]);
    const header = Buffer.alloc(10);
    header.write('TXXX');
    header[7] = body.length;
    return storedId3Text(
      Buffer.concat([
        Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 10 + body.length]),
        header,
        body,
      ]),
    );
  }
  assertEquals(textFrame('Description'), textFrame('Description\0'));
  assertNotEquals(textFrame('Description'), textFrame('Description\0Value'));
  assertNotEquals(textFrame('Description'), textFrame('Other\0'));
  assertNotEquals(textFrame('Description'), textFrame('Description\0\0'));
});

for (
  const [legacy, modern] of [
    [[{ id: 'TYER', values: ['1991'] }], [{ id: 'TDRC', values: ['1991'] }]],
    [[{ id: 'TORY', values: ['1980'] }], [{ id: 'TDOR', values: ['1980'] }]],
    [[{ id: 'TYER', values: ['1991'] }, { id: 'TDAT', values: ['2512'] }], [{
      id: 'TDRC',
      values: ['1991-12-25'],
    }]],
    [[{ id: 'TYER', values: ['1991'] }, { id: 'TDAT', values: ['2512'] }, {
      id: 'TIME',
      values: ['1234'],
    }], [{ id: 'TDRC', values: ['1991-12-25T12:34'] }]],
    [[{ id: 'IPLS', values: ['producer', 'A/B', 'guitar', 'C/D'] }], [{
      id: 'TIPL',
      values: ['producer', 'A/B'],
    }, { id: 'TMCL', values: ['guitar', 'C/D'] }]],
  ]
) {
  Deno.test(`ID3 explicit upgrade: ${legacy.map((f) => f.id).join('+')}`, () => {
    assertEquals(canonicalId3Text(legacy, 3), canonicalId3Text(modern, 4));
    const damaged = modern.map((frame) => ({
      ...frame,
      values: frame.values.map((value) => `${value}!`),
    }));
    assertNotEquals(canonicalId3Text(legacy, 3), canonicalId3Text(damaged, 4));
  });
}

Deno.test('ID3 ambiguous legacy data, duplicate frames and reordered values never disappear', () => {
  for (
    const frames of [
      [{ id: 'TDAT', values: ['2512'] }],
      [{ id: 'TYER', values: ['1991'] }, { id: 'TDAT', values: ['25'] }],
      [{ id: 'TYER', values: ['1991'] }, { id: 'TYER', values: ['1992'] }],
      [{ id: 'IPLS', values: ['producer', 'A', 'orphan'] }],
    ]
  ) assertNotEquals(canonicalId3Text(frames, 3), {});
  assertNotEquals(
    canonicalId3Text([{ id: 'TPE1', values: ['AC/DC'] }], 3),
    canonicalId3Text([{ id: 'TPE1', values: ['AC', 'DC'] }], 4),
  );
  assertNotEquals(
    canonicalId3Text([{ id: 'TPE1', values: ['A', 'B'] }], 3),
    canonicalId3Text([{ id: 'TPE1', values: ['B', 'A'] }], 4),
  );
  assertNotEquals(
    canonicalId3Text([{ id: 'TXXX', values: ['Note', 'A'] }, {
      id: 'TXXX',
      values: ['Note', 'B'],
    }], 4),
    canonicalId3Text([{ id: 'TXXX', values: ['Note', 'B'] }, {
      id: 'TXXX',
      values: ['Note', 'A'],
    }], 4),
  );
  assertNotEquals(
    canonicalId3Text([{ id: 'TDAT', values: ['2512'] }], 3),
    canonicalId3Text([], 4),
  );
  assertNotEquals(
    canonicalId3Text([{ id: 'TYER', values: ['1991'] }, {
      id: 'TDAT',
      values: ['25'],
    }], 3),
    canonicalId3Text([{ id: 'TDRC', values: ['1991'] }], 4),
  );
});

Deno.test('ID3 structure facts cover frame encodings and chapter contents, and refuse broken chapters', () => {
  const frame = (id: string, body: string, flags = 0) => {
    const header = Buffer.alloc(10);
    header.write(id);
    header[7] = body.length;
    header[9] = flags;
    return Buffer.concat([header, Buffer.from(body, 'latin1')]);
  };
  const facts = (...frames: Buffer[]) => {
    const body = Buffer.concat(frames);
    return storedId3Structure(Buffer.concat([
      Buffer.from([
        73,
        68,
        51,
        3,
        0,
        0,
        0,
        0,
        body.length >> 7,
        body.length & 127,
      ]),
      body,
    ]));
  };
  const times = '\0\0\0\0\0\0\0\x09\0\0\0\0\0\0\0\0';
  const chapter = (...frames: Buffer[]) =>
    facts(
      frame('CHAP', `a\0${times}${Buffer.concat(frames).toString('latin1')}`),
    );
  const title = frame('TIT2', '\0One');
  const link = frame('WXXX', '\0\0https://example.test');
  assertEquals(facts(title, frame('PRIV', 'owner\0data')), []);
  assertNotEquals(facts(frame('PRIV', 'owner\0data', 0x40)), []);
  assertEquals(chapter(title, link), chapter(link, title));
  assertEquals(chapter(title), chapter(frame('TIT2', '\0One\0')));
  assertNotEquals(chapter(title, link), chapter(title));
  assertNotEquals(chapter(title), chapter(frame('TIT2', '\0Two')));
  assertNotEquals(facts(frame('CTOC', 'toc\0\x03\x01a\0')), []);
  for (
    const broken of [
      frame('CHAP', 'no end'),
      frame('CHAP', 'a\0short'),
      frame('CTOC', 'toc\0\x03\x02a\0'),
    ]
  ) assertThrows(() => facts(broken), Error, 'Invalid ID3 chapter');
});
