import { assert, assertEquals } from '@std/assert';
import {
  cleanupRules,
  repairEncoding,
  undecodedBytes,
} from '../src/cleanup-rules.ts';
import { randomFrom } from './helpers/random-library.ts';
import * as strict from './helpers/strict-encoding.ts';

const utf8 = (text: string) => new TextEncoder().encode(text);
const decoded = (encoding: string, bytes: Uint8Array) =>
  new TextDecoder(encoding).decode(bytes);
const latin1 = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
/** The bytes of a text in another encoding, as far as that has its letters. */
const encodedAs = (encoding: string) => {
  const bytes = new Map(
    Array.from({ length: 256 }, (_, byte) => [
      decoded(encoding, new Uint8Array([byte])),
      byte,
    ]),
  );
  return (text: string) =>
    new Uint8Array([...text].flatMap((char) => bytes.get(char) ?? []));
};
const windows1251 = encodedAs('windows-1251');
const windows1252 = encodedAs('windows-1252');
const koi8 = encodedAs('koi8-r');
const greek = encodedAs('windows-1253');

/** The same text in every common wrong decoding. */
function wrong(text: string): string[] {
  const once = latin1(utf8(text));
  return [
    once,
    decoded('windows-1252', utf8(text)),
    decoded('windows-1251', utf8(text)),
    decoded('shift_jis', utf8(text)),
    latin1(windows1251(text)),
    decoded('windows-1252', windows1251(text)),
    decoded('windows-1251', windows1252(text)),
    decoded('windows-1252', koi8(text)),
    decoded('windows-1252', greek(text)),
    // Twice, and cut off in the middle of a letter.
    latin1(utf8(once)),
    decoded('windows-1252', utf8(decoded('windows-1252', utf8(text)))),
    once.slice(0, -1),
    once.slice(1),
  ];
}

const right = [
  '',
  ' ',
  'River Stone',
  'Café Déjà Vu',
  'Édith Piaf - Non, je ne regrette rien',
  'Straße nach München',
  'Corazón Espinado',
  'Dvořák: Rusalka',
  'ÄÖÜ',
  'naïve \u00a0 façade\u00ad',
  'Привет',
  'Группа крови',
  'Україна Ґанок',
  'Αθήνα μου',
  '東京の夜',
  'さくら さくら',
  '한국의 노래',
  'שלום עולם',
  '🎵 Musik 🎵',
  '👩‍👩‍👧 family',
  'Mixed Привет Café 東京',
  'e\u0301 combining',
  '\ufeffmarked',
  '\ufffd replaced \ufffd',
  '\u0080\u009f controls',
  '€uro “quoted” – dash…',
];
/** Bytes which only look like UTF-8, or are its rare cases. */
const bytes = [
  [0xef, 0xbb, 0xbf],
  [0xef, 0xbb, 0xbf, 0x41, 0xc3, 0xa9],
  [0x41, 0xef, 0xbb, 0xbf, 0xc3, 0xa9],
  [0xef, 0xbf, 0xbd, 0x41, 0x42, 0x43],
  [0xc0, 0x80],
  [0xc1, 0xbf, 0x41],
  [0xe0, 0x80, 0xaf],
  [0xed, 0x9f, 0xbf],
  [0xed, 0xa0, 0x80],
  [0xed, 0xa0, 0xb5, 0xed, 0xb1, 0x90],
  [0xf0, 0x8f, 0xbf, 0xbf],
  [0xf0, 0x90, 0x80, 0x80],
  [0xf4, 0x8f, 0xbf, 0xbf],
  [0xf4, 0x90, 0x80, 0x80],
  [0xf5, 0x80, 0x80, 0x80],
  [0xff, 0xfe, 0x41, 0x00],
  [0x80],
  [0xc3],
  [0xc3, 0x28],
  [0xe2, 0x82],
  [0xe2, 0x28, 0xa1],
];
const broken = [
  '\ud800',
  '\udc00',
  '\udc00\ud800',
  'a\ud83c',
  '\udfb5b',
  '\ud83cé\udfb5',
  'Ã\ud800©',
];

function same(text: string, note = '') {
  assertEquals(
    [repairEncoding(text), undecodedBytes(text)],
    [strict.repairEncoding(text), strict.undecodedBytes(text)],
    `${note} ${JSON.stringify(text)}`,
  );
}

Deno.test('cleanup encoding: every known text is judged as before', () => {
  const texts = [
    ...right,
    ...right.flatMap(wrong),
    ...bytes.map((list) => latin1(new Uint8Array(list))),
    ...bytes.map((list) => decoded('windows-1252', new Uint8Array(list))),
    ...bytes.map((list) => `Café ${latin1(new Uint8Array(list))} Привет`),
    ...broken,
  ];
  for (const text of texts) same(text);
  for (const text of ['Café ', 'CafÃ© ', 'Ïðèâåò ', 'Привет ', 'x\u00a0']) {
    for (const length of [1, 63, 1024]) same(text.repeat(length));
  }
  // The list has to hold what it is meant to compare.
  const repaired = texts.filter((text) => strict.repairEncoding(text) !== null);
  const undecoded = texts.filter(strict.undecodedBytes);
  assert(repaired.length >= 20, `${repaired.length} repaired`);
  assert(undecoded.length >= 60, `${undecoded.length} undecoded`);
  assert(
    undecoded.some((text) => strict.repairEncoding(text) === null),
    'text which is broken and cannot be repaired',
  );
});

for (const seed of [1, 2, 3]) {
  Deno.test(`cleanup encoding: generated texts are judged as before (seed ${seed})`, () => {
    const random = randomFrom(seed);
    const pick = <T>(values: readonly T[]): T =>
      values[Math.floor(random() * values.length)];
    const letters = [...new Set(right.join(''))];
    const lead = [0xc2, 0xc3, 0xd0, 0xd1, 0xe2, 0xe3, 0xed, 0xef, 0xf0, 0xf4];
    const word = () =>
      Array.from({ length: 1 + Math.floor(random() * 12) }, () => pick(letters))
        .join('');
    const raw = () =>
      new Uint8Array(
        Array.from(
          { length: 1 + Math.floor(random() * 10) },
          () =>
            random() < 0.4
              ? pick(lead)
              : random() < 0.7
              ? 0x80 + Math.floor(random() * 64)
              : Math.floor(random() * 256),
        ),
      );
    for (let i = 0; i < 3000; i++) {
      const text = pick([
        word,
        () => pick(wrong(word())),
        () => pick(wrong(pick(right))),
        () => latin1(raw()),
        () => decoded('windows-1252', raw()),
        () => `${pick(right)} ${latin1(raw())}`,
        () => pick(right) + pick(broken),
      ])();
      same(text, `seed ${seed}, text ${i}:`);
    }
  });
}

Deno.test('cleanup encoding: ordinary text with accents costs no exception', () => {
  const { decode } = TextDecoder.prototype;
  let thrown = 0;
  TextDecoder.prototype.decode = function (...args) {
    try {
      return decode.apply(this, args);
    } catch (error) {
      thrown++;
      throw error;
    }
  };
  try {
    for (const title of ['Café Déjà Vu', 'Straße', 'Corazón', 'CafÃ']) {
      cleanupRules({
        title: [title],
        artists: ['Édith Piaf'],
        album: [`${title} (été)`],
        albumArtists: null,
        genre: ['Variété'],
        trackNumber: ['1'],
      }, `/music/Édith Piaf/${title}.mp3`);
    }
  } finally {
    TextDecoder.prototype.decode = decode;
  }
  assertEquals(thrown, 0);
});
