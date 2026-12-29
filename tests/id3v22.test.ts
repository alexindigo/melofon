import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { parseFile } from 'music-metadata';
import { Demuxer } from 'node-av';
import { TagLib } from 'taglib-wasm';
import { storedId3Frames } from '../src/id3-text.ts';
import { upgradeId3v22 } from '../src/id3v22.ts';
import { createMedia } from '../src/media.ts';
import { TagWriteRefusedError } from '../src/tag-refusal.ts';
import {
  assertReadsTheSame,
  readTextTags,
  snapshotTextTags,
  writeTags,
} from '../src/tags.ts';
import {
  apeTag,
  gainItems,
  id3Tag,
  id3Text,
  legacyTrailer,
  mpegAudio,
  type StoredFrame,
} from './helpers/old-tags.ts';

const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));
const OLD = Buffer.concat([PNG, Buffer.from('old')]);
const audio = await mpegAudio();
const media = createMedia();
const latin1 = (text: string) => Buffer.from(text, 'latin1');
const utf16 = (text: string) =>
  Buffer.concat([Buffer.from([1, 255, 254]), Buffer.from(text, 'utf16le')]);

/** What iTunes wrote for a ripped song. */
const itunes: StoredFrame[] = [
  ['TT2', utf16('Artist - Šong')],
  ['TP1', id3Text('Artist')],
  ['TP2', id3Text('Band')],
  ['TCM', id3Text('Composer')],
  ['TAL', id3Text('Album')],
  ['TRK', id3Text('3/12')],
  ['TPA', id3Text('1/2')],
  ['TYE', id3Text('1999')],
  ['TCO', id3Text('Rock')],
  ['TBP', id3Text('120')],
  ['TCP', id3Text('1')],
  ['TEN', id3Text('iTunes v4.9')],
  ['COM', latin1('\0eng\0My comment')],
  ['COM', latin1('\0engiTunNORM\0 000002A1 0000031B')],
  ['COM', latin1('\0engiTunSMPB\0 00000000 00000210')],
  ['COM', latin1('\0engiTunes_CDDB_IDs\x0012+ABC')],
  ['PIC', Buffer.concat([latin1('\0PNG\x03\0'), OLD])],
  ['ULT', latin1('\0eng\0Old words')],
];

async function inFile(
  parts: Uint8Array[],
  run: (path: string, bytes: Uint8Array) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'id3v22-' });
  try {
    const bytes = new Uint8Array(Buffer.concat(parts));
    await Deno.writeFile(`${dir}/song.mp3`, bytes);
    await run(`${dir}/song.mp3`, bytes);
    assertEquals([...Deno.readDirSync(dir)].length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
async function ffmpeg(path: string) {
  const input = await Demuxer.open(path);
  try {
    return { ...input.metadata };
  } finally {
    await input.close();
  }
}
function tagOf(file: Uint8Array) {
  const size = file[6] * 2097152 + file[7] * 16384 + file[8] * 128 + file[9];
  return file.subarray(0, 10 + size);
}

for (
  const [name, behind] of Object.entries({
    'alone': [],
    'with ID3v1': [legacyTrailer()],
    'with an APE tag and ID3v1': [apeTag(gainItems), legacyTrailer()],
  } as Record<string, Uint8Array[]>)
) {
  Deno.test(`ID3v2.2 ${name}: title, cover and lyrics are saved, and all else means the same`, async () => {
    await inFile([id3Tag(2, itunes), audio, ...behind], async (path, bytes) => {
      const [before, seen, print] = [
        (await parseFile(path)).common,
        await ffmpeg(path),
        await media.fingerprint(path),
      ];
      const snapshot = await snapshotTextTags(path, ['title']);
      await writeTags(path, { text: { title: ['Šong'] } });
      const titled = await Deno.readFile(path);
      assertEquals(titled[3], 4);
      assert(Buffer.from(titled).includes(audio));
      assertEquals(await media.fingerprint(path), print);
      const { title, titlesort: _, lyrics, ...common } =
        (await parseFile(path)).common;
      assertEquals(title, 'Šong');
      // That reader finds no lyrics in the old tag.
      assertEquals(lyrics?.map(({ text }) => text), ['Old words']);
      // The date gets the more exact name of the newer tag.
      const { title: old, titlesort: __, ...others } = before;
      assertEquals({ ...common, date: undefined }, {
        ...others,
        date: undefined,
      });
      assertEquals(old, 'Artist - Šong');
      const { title: newTitle, ...rest } = await ffmpeg(path);
      assertEquals(newTitle, 'Šong');
      for (const [key, value] of Object.entries(seen)) {
        if (key !== 'title' && key in rest) assertEquals(rest[key], value, key);
      }
      // Undo brings back the value, not the old tag.
      await writeTags(path, {
        text: snapshot.values,
        expectedText: { title: ['Šong'] },
        restoreText: snapshot,
      });
      assertEquals((await readTextTags(path)).title, ['Artist - Šong']);

      await Deno.writeFile(path, bytes);
      await writeTags(path, { picture: { bytes: PNG, mime: 'image/png' } });
      const covered = (await parseFile(path)).common;
      assertEquals(covered.picture!.map(({ data }) => Buffer.from(data)), [
        Buffer.from(PNG),
      ]);
      assertEquals(covered.lyrics?.[0].text, 'Old words');

      await Deno.writeFile(path, bytes);
      await writeTags(path, { lyrics: { text: 'New words', lang: 'deu' } });
      const sung = (await parseFile(path)).common;
      assertEquals([sung.lyrics?.[0].text, sung.lyrics?.length], [
        'New words',
        1,
      ]);
      assertEquals(sung.picture!.length, 1);
    });
  });
}

/** Every text and link that has a name of its own in both versions, by what
 * TagLib calls it. TagLib never sees the old tag. */
Deno.test('ID3v2.2: each frame gets the name that means the same', async () => {
  const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
  const expected: Record<string, [string, string]> = {
    TT1: ['TIT1', 'Work'],
    TT3: ['TIT3', 'Subtitle'],
    TP3: ['TPE3', 'Conductor'],
    TP4: ['TPE4', 'Remixer'],
    TCM: ['TCOM', 'Composer'],
    TXT: ['TEXT', 'Lyricist'],
    TOA: ['TOPE', 'Original artist'],
    TOL: ['TOLY', 'Original lyricist'],
    TOT: ['TOAL', 'Original album'],
    TOF: ['TOFN', 'original.mp3'],
    TPB: ['TPUB', 'Label'],
    TCR: ['TCOP', '1999 Label'],
    TEN: ['TENC', 'Encoder'],
    TSS: ['TSSE', 'LAME'],
    TKE: ['TKEY', 'Am'],
    TLA: ['TLAN', 'eng'],
    TRC: ['TSRC', 'AABBC1234567'],
    TMT: ['TMED', 'CD'],
    TLE: ['TLEN', '1234'],
    TST: ['TSOT', 'Sort title'],
    TSP: ['TSOP', 'Sort artist'],
    TSA: ['TSOA', 'Sort album'],
    TS2: ['TSO2', 'Sort band'],
    TSC: ['TSOC', 'Sort composer'],
  };
  const frames = Object.entries(expected).map(([id, [, text]]) =>
    [id, id3Text(text)] as StoredFrame
  );
  await inFile(
    [id3Tag(2, [['TT2', id3Text('Artist - Song')], ...frames]), audio],
    async (path, bytes) => {
      assertEquals(
        storedId3Frames(upgradeId3v22(tagOf(bytes))).slice(1).map((
          { id, data },
        ) => [id, Buffer.from(data).toString()]),
        Object.values(expected).map(([id, text]) => [id, `\0${text}`]),
      );
      await writeTags(path, { text: { title: ['Song'] } });
      using file = await lib.open(path);
      const found = Object.fromEntries(
        file.getId3v2Frames().map((
          { id, data },
        ) => [id, Buffer.from(data.subarray(1)).toString()]),
      );
      assertEquals(found, {
        TIT2: 'Song',
        ...Object.fromEntries(Object.values(expected)),
      });
    },
  );
});

Deno.test('ID3v2.2: the size of the file and recording dates are kept', async () => {
  await inFile([
    id3Tag(2, [title, ['TSI', id3Text('123456')], ['TRD', id3Text('June')]]),
    audio,
  ], async (path) => {
    await writeTags(path, { text: { title: ['Song'] } });
    const saved = tagOf(await Deno.readFile(path));
    assertEquals(
      storedId3Frames(saved).filter(({ id }) => id !== 'TIT2').map((
        { id, data },
      ) => [id, Buffer.from(data).toString()]),
      [['TSIZ', '\0' + '123456'], ['TRDA', '\0June']],
    );
  });
});

Deno.test('ID3v2.2: year, date and time become one date', async () => {
  await inFile([
    id3Tag(2, [
      ['TT2', id3Text('Artist - Song')],
      ['TYE', id3Text('1999')],
      ['TDA', id3Text('0412')],
      ['TIM', id3Text('1830')],
    ]),
    audio,
  ], async (path) => {
    await writeTags(path, { text: { title: ['Song'] } });
    assertEquals((await parseFile(path)).common.date, '1999-12-04T18:30');
  });
});

const title: StoredFrame = ['TT2', id3Text('Artist - Song')];
/** Empty space at its end, then optionally something that should not be there. */
const padded = (behind = '') => {
  const tag = Buffer.concat([
    id3Tag(2, [title]),
    Buffer.alloc(64),
    latin1(behind),
  ]);
  tag[9] = tag.length - 10;
  return tag;
};
const packed = (flag: number) => {
  const tag = Buffer.from(id3Tag(2, [title]));
  tag[5] = flag;
  return tag;
};
for (
  const [name, reason, tag] of [
    [
      'another tag behind it',
      'unknown_data',
      Buffer.concat([
        padded(),
        id3Tag(4, [['PRIV', latin1('example.invalid\0data')]]),
      ]),
    ],
    ['data behind its empty space', 'unknown_data', padded('TP1 lost')],
    ['an unsynchronized tag', 'id3v22', packed(0x80)],
    ['a compressed tag', 'id3v22', packed(0x40)],
    ['an encrypted part', 'id3v22', id3Tag(2, [title, ['CRM', id3Text('x')]])],
    ['a linked part', 'id3v22', id3Tag(2, [title, ['LNK', latin1('TT2x\0')]])],
    [
      'a picture of an unknown kind',
      'id3v22',
      id3Tag(2, [
        title,
        ['PIC', latin1('\0-->\x03\0http://example.invalid')],
      ]),
    ],
    [
      'a frame beyond the tag',
      'damaged_tags',
      (() => {
        const tag = Buffer.from(id3Tag(2, [title]));
        tag[14] = 9;
        return tag;
      })(),
    ],
  ] as const
) {
  Deno.test(`ID3v2.2 with ${name} stays as it is`, async () => {
    await inFile([tag, audio], async (path, bytes) => {
      const error = await assertRejects(
        () => writeTags(path, { text: { title: ['Song'] } }),
        TagWriteRefusedError,
      );
      assertEquals(error.reason, reason);
      assertEquals(await Deno.readFile(path), bytes);
    });
  });
}

Deno.test('ID3v2.2: a reader that knows the old tag must find the same under the new names', async () => {
  const read = async (tag: Uint8Array) => {
    let meta!: Awaited<ReturnType<typeof parseFile>>;
    await inFile([tag, audio], async (path) => {
      meta = await parseFile(path);
    });
    return meta;
  };
  const old = await read(id3Tag(2, [title, ['TXT', id3Text('Poet')]]));
  const newer = (...more: StoredFrame[]) =>
    read(id3Tag(3, [['TIT2', id3Text('Artist - Song')], ...more]));
  assertReadsTheSame(
    old,
    await newer(['TEXT', id3Text('Poet')], ['TSOT', id3Text('More')]),
  );
  for (const [id, text] of [['TOLY', 'Poet'], ['TEXT', 'Other']]) {
    const wrong = await newer([id, id3Text(text)]);
    await assertRejects(
      () => Promise.try(() => assertReadsTheSame(old, wrong)),
      TagWriteRefusedError,
      'lyricist',
    );
  }
});

Deno.test('ID3v2.2: empty space behind the frames is no obstacle', async () => {
  await inFile([padded(), audio], async (path) => {
    await writeTags(path, { text: { title: ['Song'] } });
    assertEquals((await readTextTags(path)).title, ['Song']);
  });
});
