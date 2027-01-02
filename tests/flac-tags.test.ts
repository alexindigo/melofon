import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { parseFile } from 'music-metadata';
import { Demuxer } from 'node-av';
import { accountForFlac, onlyFlacTagsDiffer } from '../src/flac-account.ts';
import { embeddedLyrics } from '../src/lyrics.ts';
import { createMedia } from '../src/media.ts';
import { assemble } from '../src/mp3-parts.ts';
import { TagWriteRefusedError } from '../src/tag-refusal.ts';
import {
  createTagWriter,
  disagreeingTextFields,
  readTextTags,
  snapshotTextTags,
  type TagChange,
  writeTags,
} from '../src/tags.ts';
import {
  apeTag,
  id3Tag,
  id3Text,
  legacyTrailer,
  picture,
  type StoredFrame,
} from './helpers/old-tags.ts';
import { privateCopies } from './helpers/private-copies.ts';

const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));
const media = createMedia();
const latin1 = (text: string) => Buffer.from(text, 'latin1');
type Block = [type: number, body: Uint8Array];

const fixture = Buffer.from(
  await Deno.readFile('tests/fixtures/media/clip.flac'),
);
/** A walk of our own. `at`: where the blocks begin. */
function read(file: Uint8Array) {
  const bytes = Buffer.from(file);
  let at = bytes.toString('latin1', 0, 3) === 'ID3'
    ? 10 + bytes[7] * 16384 + bytes[8] * 128 + bytes[9]
    : 0;
  const front = bytes.subarray(0, at);
  assertEquals(bytes.toString('latin1', at, at + 4), 'fLaC');
  at += 4;
  const blocks: Block[] = [];
  for (let last = false; !last;) {
    last = bytes[at] >= 128;
    const end = at + 4 + bytes.readUIntBE(at + 1, 3);
    blocks.push([bytes[at] & 127, bytes.subarray(at + 4, end)]);
    at = end;
  }
  return { front, blocks, sound: bytes.subarray(at) };
}
const { blocks: [streamInfo], sound } = read(fixture);

const comments = (...list: string[]): Block => {
  const text = (value: string) => {
    const bytes = Buffer.from(value);
    const head = Buffer.alloc(4);
    head.writeUInt32LE(bytes.length);
    return Buffer.concat([head, bytes]);
  };
  const count = Buffer.alloc(4);
  count.writeUInt32LE(list.length);
  return [4, Buffer.concat([text('ripper 1.0'), count, ...list.map(text)])];
};
const words = comments(
  'TITLE=Artist - Song',
  'ARTIST=Artist',
  'comment=Kept as it is',
  'REPLAYGAIN_TRACK_GAIN=-3.45 dB',
);
function flac(
  { front = Buffer.alloc(0), blocks = [words], end = Buffer.alloc(0) }: {
    front?: Uint8Array;
    blocks?: Block[];
    end?: Uint8Array;
  } = {},
) {
  const all = [streamInfo, ...blocks];
  return Buffer.concat([
    front,
    latin1('fLaC'),
    ...all.flatMap(([type, body], at) => {
      const head = Buffer.alloc(4);
      head[0] = type | (at === all.length - 1 ? 128 : 0);
      head.writeUIntBE(body.length, 1, 3);
      return [head, body];
    }),
    sound,
    end,
  ]);
}
/** What rippers and studios keep. The seek points count from the first frame. */
const seekTable: Block = [
  3,
  Buffer.from('000000000000000000000000000000001000', 'hex'),
];
/** One track with one index, and the end of the disc. */
const cueSheet: Block = [5, Buffer.alloc(396 + 48 + 36)];
cueSheet[1].set(latin1('1234567890123'));
cueSheet[1][395] = 2;
cueSheet[1].set([1], 396 + 8);
cueSheet[1].set([1], 396 + 35);
cueSheet[1].set([170], 396 + 48 + 8);
const extra: Block[] = [
  seekTable,
  [2, latin1('Appldata of a program')],
  cueSheet,
  [77, latin1('a kind from the future')],
  [1, Buffer.alloc(300)],
];

const id3 = (version: 2 | 3 | 4, ...more: StoredFrame[]) =>
  id3Tag(version, [
    [version === 2 ? 'TT2' : 'TIT2', id3Text('Artist - Song')],
    [version === 2 ? 'TCM' : 'TCOM', id3Text('Composer')],
    ...more,
  ]);
/** ID3v1 without anything that a fix of the title would touch. */
const quiet = legacyTrailer();
quiet.fill(0, 3, 33);

const changes: Record<string, TagChange> = {
  title: { text: { title: ['Song'] } },
  cover: { picture: { bytes: PNG, mime: 'image/png' } },
  lyrics: { lyrics: { text: '[lang:eng]\nNew words', lang: 'eng' } },
};

async function inFile(
  bytes: Uint8Array,
  run: (path: string, bytes: Uint8Array) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'flac-tags-' });
  try {
    await Deno.writeFile(`${dir}/song.flac`, bytes);
    await run(`${dir}/song.flac`, new Uint8Array(bytes));
    assertEquals([...Deno.readDirSync(dir)].length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const others = (file: Uint8Array) =>
  read(file).blocks.filter(([type]) => ![1, 4, 6].includes(type)).map((
    [type, body],
  ) => `${type} ${Buffer.from(body).toString('latin1')}`);

const songs: Record<string, Uint8Array> = {
  'nothing around it': flac({ blocks: [...extra, words] }),
  'ID3v2.3 in front': flac({ front: id3(3), blocks: [words, ...extra] }),
  'ID3v2.2 in front': flac({ front: id3(2) }),
  'ID3v2.4 with a picture and words in front': flac({
    front: id3(4, ['APIC', picture('old')], [
      'USLT',
      latin1('\0eng\0Old words'),
    ]),
    blocks: [...extra, words],
  }),
  'ID3v1 behind': flac({ blocks: [words, ...extra], end: quiet }),
  'both': flac({ front: id3(3), end: quiet }),
};
for (const [name, file] of Object.entries(songs)) {
  Deno.test(`FLAC with ${name}: a save changes the field wherever it is, and nothing else`, async () => {
    const front = read(file).front;
    for (const [kind, change] of Object.entries(changes)) {
      await inFile(file, async (path, bytes) => {
        const label = `${name}, ${kind}`;
        const print = await media.fingerprint(path);
        const snapshot = await snapshotTextTags(path, ['title']);
        await writeTags(path, change);
        const saved = await Deno.readFile(path);
        assertEquals(others(saved), others(bytes), label);
        assertEquals(read(saved).sound, read(bytes).sound, label);
        assertEquals(await media.fingerprint(path), print, label);

        const { common, native } = await parseFile(path);
        assertEquals(common.comment?.[0].text, 'Kept as it is');
        assertEquals(common.replaygain_track_gain?.dB, -3.45);
        const inFront = Object.entries(native).find(([family]) =>
          family.startsWith('ID3v2')
        )?.[1] ?? [];
        assertEquals(inFront.length > 0, front.length > 0);
        const valueInFront = (id: string) =>
          inFront.find((tag) => tag.id === id)?.value;
        if (front.length) {
          // What it does not have, it does not get: then it is not touched.
          const held = kind === 'title' || front.includes('APIC');
          if (held) assertEquals(valueInFront('TCOM'), 'Composer', label);
          else assertEquals(read(saved).front, front, label);
        }
        if (kind === 'cover') {
          assertEquals(
            Object.values(native).flat().filter(({ id }) =>
              /^(APIC|METADATA_BLOCK_PICTURE)$/.test(id)
            ).map(({ value }) =>
              Buffer.from((value as { data: Uint8Array }).data)
            ),
            Array(front.includes('APIC') ? 2 : 1).fill(Buffer.from(PNG)),
            label,
          );
        }
        if (kind === 'lyrics') {
          assertEquals(
            embeddedLyrics(await parseFile(path)).map(({ entry }) => [
              entry.language,
              entry.lines.map(({ text }) => text).join(),
            ]),
            [['eng', 'New words']],
            label,
          );
        }
        if (kind !== 'title') return;
        assertEquals(common.title, 'Song');
        assertEquals((await readTextTags(path)).title, ['Song']);
        if (front.length) assertEquals(valueInFront('TIT2'), 'Song');
        const input = await Demuxer.open(path);
        const { TITLE, title = TITLE } = input.metadata;
        await input.close();
        assertEquals(title, 'Song');
        await writeTags(path, {
          text: snapshot.values,
          expectedText: { title: ['Song'] },
          restoreText: snapshot,
        });
        const undone = await parseFile(path);
        for (const tag of Object.values(undone.native).flat()) {
          if (/^(TITLE|TIT2)$/.test(tag.id)) {
            assertEquals(tag.value, 'Artist - Song');
          }
        }
        assertEquals(others(await Deno.readFile(path)), others(bytes));
      });
    }
  });
}

Deno.test('FLAC: a field that only the tag in front has shows, is fixed there and in FLAC, and undone', async () => {
  const file = flac({ front: id3(3), blocks: [comments('ARTIST=Artist')] });
  await inFile(file, async (path) => {
    assertEquals((await parseFile(path)).common.title, 'Artist - Song');
    assertEquals((await readTextTags(path)).title, ['Artist - Song']);
    const snapshot = await snapshotTextTags(path, ['title']);
    await writeTags(path, changes.title);
    assertEquals((await parseFile(path)).common.title, 'Song');
    await writeTags(path, { text: snapshot.values, restoreText: snapshot });
    assertEquals((await readTextTags(path)).title, ['Artist - Song']);
    assertEquals(await disagreeingTextFields(path), []);
  });
});

const legacy = legacyTrailer();
const damagedFront = (() => {
  const tag = Buffer.concat([id3(4), Buffer.alloc(60)]);
  tag[8] = tag.length - 10 >> 7;
  tag[9] = tag.length - 10 & 127;
  tag.write('left', tag.length - 20);
  return tag;
})();
const refused: Record<string, [string, Uint8Array, kinds?: string[]]> = {
  // Its 128 bytes count as sound. The cover does not touch them.
  'the title in ID3v1 behind': ['old_end', flac({ end: legacy }), ['title']],
  'another title in front': [
    'tags_disagree',
    flac({ front: id3Tag(4, [['TIT2', id3Text('Track 01')]]) }),
    ['title'],
  ],
  'an APE tag behind': ['ape_tag', flac({ end: apeTag([['Title', 'Old']]) })],
  'two tags in front': [
    'unknown_data',
    flac({ front: Buffer.concat([id3(4), id3(4)]) }),
  ],
  'data in the empty space in front': [
    'unknown_data',
    flac({ front: damagedFront }),
  ],
  'data between the tag and FLAC': [
    'unknown_data',
    flac({ front: Buffer.concat([id3(4), latin1('junk')]) }),
  ],
  'data in its padding': [
    'unknown_data',
    flac({ blocks: [words, [1, latin1('\0\0hidden\0')]] }),
  ],
  'data in front of its sound': [
    'unknown_data',
    (() => {
      const file = flac();
      const at = file.length - sound.length;
      return Buffer.concat([
        file.subarray(0, at),
        latin1('junk'),
        file.subarray(at),
      ]);
    })(),
  ],
  'two lists of comments': ['unknown_data', flac({ blocks: [words, words] })],
  'data behind its comments': [
    'unknown_data',
    flac({ blocks: [[4, Buffer.concat([words[1], latin1('more')])]] }),
  ],
  'a comment without a name': [
    'unrelated_tag',
    flac({ blocks: [comments('TITLE=Artist - Song', 'nothing')] }),
  ],
};
for (const [name, [reason, file, kinds]] of Object.entries(refused)) {
  Deno.test(`FLAC with ${name} stays as it is`, async () => {
    for (const [kind, change] of Object.entries(changes)) {
      await inFile(file, async (path, bytes) => {
        if (kinds && !kinds.includes(kind)) {
          await writeTags(path, change);
          assertEquals(
            read(await Deno.readFile(path)).sound,
            read(bytes).sound,
          );
          return;
        }
        const error = await assertRejects(
          () => writeTags(path, change),
          TagWriteRefusedError,
        );
        assertEquals(error.reason, reason, kind);
        assertEquals(await Deno.readFile(path), bytes);
      });
    }
  });
}

Deno.test('FLAC: a fix is fine when ID3v1 behind it does not have the field', async () => {
  await inFile(flac({ end: legacy }), async (path) => {
    await writeTags(path, { text: { albumArtists: ['All'], album: ['New'] } });
    assertEquals((await readTextTags(path)).album, ['New']);
  });
});

Deno.test('FLAC: the account sees every loss, and a save with one is not published', async () => {
  const account = async (file: Uint8Array) => {
    let result!: Awaited<ReturnType<typeof accountForFlac>>;
    await inFile(file, async (path) => {
      result = await accountForFlac(path);
    });
    return result;
  };
  const front = id3(3);
  const song = flac({ front, blocks: [...extra, words], end: quiet });
  const before = await account(song);
  const same = async (file: Uint8Array) =>
    onlyFlacTagsDiffer(before, await account(file), {
      comment: (name) => name === 'TITLE',
      pictures: false,
    });
  const titled = comments(
    'REPLAYGAIN_TRACK_GAIN=-3.45 dB',
    'COMMENT=Kept as it is',
    'TITLE=Song',
    'ARTIST=Artist',
  );
  const saved = (blocks: Block[]) => flac({ front, blocks, end: quiet });
  // Order and capitals of names mean nothing, nor does the amount of padding.
  assert(await same(saved([...extra.slice(0, -1), titled])));
  for (
    const [name, file] of Object.entries({
      'a block is gone': saved([...extra.slice(1), titled]),
      'blocks changed places': saved([
        extra[1],
        extra[0],
        ...extra.slice(2),
        titled,
      ]),
      'a comment is gone': saved([...extra, comments('ARTIST=Artist')]),
      'a picture is new': saved([...extra, titled, [6, Buffer.alloc(40)]]),
      'the front is gone': flac({ blocks: [...extra, titled], end: quiet }),
      'the end is gone': flac({ front, blocks: [...extra, titled] }),
    })
  ) assertEquals(await same(file), false, name);

  for (const lost of [0, 1, 2]) {
    const write = createTagWriter({
      assemble: (target, source, parts) =>
        assemble(target, source, parts.filter((_, at) => at !== lost)),
    });
    await inFile(song, async (path, bytes) => {
      await assertRejects(() => write(path, changes.title), Error);
      assertEquals(await Deno.readFile(path), bytes, `part ${lost}`);
    });
  }
});

Deno.test('FLAC: in ID3v1 behind it a track or genre is a number, and only text can be blank', async () => {
  const tag = (change: (tag: Buffer) => void) => {
    const bytes = Buffer.alloc(128);
    bytes.write('TAG');
    bytes.fill(' ', 3, 125);
    bytes[125] = 0;
    bytes[127] = 255;
    change(bytes);
    return bytes;
  };
  const track: TagChange = { text: { trackNumber: ['7'] } };
  const genre: TagChange = { text: { genre: ['Pop'] } };
  for (
    const [end, change, saved] of [
      [tag(() => {}), changes.title, true],
      [tag(() => {}), track, true],
      [tag(() => {}), genre, true],
      [tag((bytes) => bytes[126] = 32), track, false],
      [tag((bytes) => bytes[126] = 5), track, false],
      [tag((bytes) => bytes[127] = 0), genre, false],
      [tag((bytes) => bytes[127] = 32), genre, false],
      [tag((bytes) => bytes.write('Old', 3)), changes.title, false],
    ] as [Buffer, TagChange, boolean][]
  ) {
    await inFile(flac({ end }), async (path, bytes) => {
      if (saved) return await writeTags(path, change);
      const error = await assertRejects(
        () => writeTags(path, change),
        TagWriteRefusedError,
      );
      assertEquals(error.reason, 'old_end');
      assertEquals(await Deno.readFile(path), bytes);
    });
  }
});

Deno.test('FLAC: every private copy of a save can be found by who asked for it', async () => {
  // The tag in front has a title, but no picture: then it is left as it is.
  for (const [kind, count] of [['title', 3], ['cover', 1]] as const) {
    await inFile(flac({ front: id3(3) }), async (path, bytes) => {
      const copies = await privateCopies(() =>
        writeTags(path, { ...changes[kind], copiesOf: 'asked' })
      );
      assertEquals(copies.length, count, kind);
      assertEquals(copies.filter((n) => !n.startsWith('.tags-asked.')), []);
      const { front } = read(await Deno.readFile(path));
      assertEquals(Buffer.compare(front, read(bytes).front) === 0, count === 1);
    });
  }
});
