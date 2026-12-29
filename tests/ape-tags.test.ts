import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { parseFile } from 'music-metadata';
import { Demuxer } from 'node-av';
import { createMedia } from '../src/media.ts';
import { type TagRefusal, TagWriteRefusedError } from '../src/tag-refusal.ts';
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
  gainItems,
  id3Tag,
  id3Text,
  legacyTrailer,
  mpegAudio,
  picture,
} from './helpers/old-tags.ts';

const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));
const OLD = new Uint8Array(Buffer.concat([PNG, Buffer.from('old')]));
const audio = await mpegAudio();
const media = createMedia();

type Items = [string, string | Uint8Array][];
const id3 = (version: 3 | 4, ...more: [string, Uint8Array][]) =>
  id3Tag(version, [
    ['TIT2', id3Text('Artist - Song')],
    ['TPE1', id3Text('Artist')],
    ['TALB', id3Text('Album')],
    ...more,
  ]);
const words: Items = [
  ['Title', 'Artist - Song'],
  ['Artist', 'Artist'],
  ['Year', '1999'],
];
const cover: [string, Uint8Array] = [
  'Cover Art (Front)',
  new Uint8Array(Buffer.concat([Buffer.from('old.png\0'), OLD])),
];

/** The items as they are on disk. Reads fixed places, like a stranger would. */
function itemsOf(file: Uint8Array): Record<string, string> {
  let bytes = Buffer.from(file);
  if (bytes.subarray(-128, -125).toString() === 'TAG') {
    bytes = bytes.subarray(0, -128);
  }
  const footer = bytes.subarray(-32);
  assertEquals(footer.subarray(0, 8).toString(), 'APETAGEX');
  let at = bytes.length - footer.readUInt32LE(12);
  const result: Record<string, string> = {};
  for (let n = footer.readUInt32LE(16); n > 0; n--) {
    const length = bytes.readUInt32LE(at);
    const zero = bytes.indexOf(0, at + 8);
    const end = zero + 1 + length;
    result[bytes.subarray(at + 8, zero).toString()] = bytes.subarray(at, end)
      .toString('latin1');
    at = end;
  }
  assertEquals(at, bytes.length - 32);
  return result;
}
function apeBytes(file: Uint8Array) {
  const bytes = Buffer.from(file);
  return bytes.subarray(
    bytes.indexOf('APETAGEX'),
    bytes.lastIndexOf('APETAGEX') + 32,
  ).toString('latin1');
}
const valueOf = (item: string) => item.slice(item.indexOf('\0', 8) + 1);

async function ffmpegTitle(path: string) {
  const input = await Demuxer.open(path);
  try {
    return input.metadata.title ?? null;
  } finally {
    await input.close();
  }
}

async function inFile(
  bytes: Uint8Array,
  run: (path: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'ape-tags-' });
  try {
    await Deno.writeFile(`${dir}/song.mp3`, bytes);
    await run(`${dir}/song.mp3`);
    assertEquals([...Deno.readDirSync(dir)].length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const changes: Record<string, TagChange> = {
  title: { text: { title: ['Song'] } },
  cover: { picture: { bytes: PNG, mime: 'image/png' } },
  lyrics: { lyrics: { text: 'New words', lang: 'eng' } },
};
const itemFor: Record<string, string> = {
  title: 'Title',
  cover: 'Cover Art (Front)',
  lyrics: 'Lyrics',
};

/** `ape`: where the APE tag must have the new value too. */
const songs: Record<
  string,
  { parts: Uint8Array[]; ape: string[]; alone?: boolean }
> = {
  'gain values, ID3v2.4': {
    parts: [id3(4), audio, apeTag(gainItems)],
    ape: [],
  },
  'gain values, ID3v2.3 and ID3v1': {
    parts: [id3(3), audio, apeTag(gainItems), legacyTrailer()],
    ape: [],
  },
  'gain values without a header': {
    parts: [id3(4), audio, apeTag(gainItems, false)],
    ape: [],
  },
  'gain values and no other tag': {
    parts: [audio, apeTag(gainItems)],
    ape: [],
  },
  'words in both': {
    parts: [id3(4), audio, apeTag([...words, ...gainItems])],
    ape: ['title'],
  },
  'everything in both': {
    parts: [
      id3(4, ['APIC', picture('old')]),
      audio,
      apeTag([...gainItems, cover, ...words, ['Lyrics', 'Old words']]),
      legacyTrailer(),
    ],
    ape: ['title', 'cover', 'lyrics'],
  },
  'words in APE alone': {
    parts: [audio, apeTag([...words, ...gainItems])],
    ape: ['title', 'cover', 'lyrics'],
    alone: true,
  },
  'words in APE and ID3v1': {
    parts: [audio, apeTag([...gainItems, ...words]), legacyTrailer()],
    ape: ['title', 'cover', 'lyrics'],
    alone: true,
  },
};

for (const [name, { parts, ape, alone }] of Object.entries(songs)) {
  Deno.test(`APE tag: ${name}: a save changes its own field only, and undo brings the tag back`, async () => {
    const bytes = new Uint8Array(Buffer.concat(parts));
    for (const [kind, change] of Object.entries(changes)) {
      await inFile(bytes, async (path) => {
        const before = await media.fingerprint(path);
        const snapshot = await snapshotTextTags(path, ['title']);
        await writeTags(path, change);
        const saved = await Deno.readFile(path);

        const { [itemFor[kind]]: old, ...others } = itemsOf(bytes);
        const { [itemFor[kind]]: item, ...kept } = itemsOf(saved);
        assertEquals(kept, others, `${kind}: other items`);
        if (!ape.includes(kind)) assertEquals(item, old);
        else {
          assertEquals(
            valueOf(item),
            kind === 'title'
              ? 'Song'
              : kind === 'lyrics'
              ? 'New words'
              : `cover.png\0${Buffer.from(PNG).toString('latin1')}`,
          );
        }
        assertEquals(
          Buffer.from(saved).subarray(0, 3).toString() === 'ID3',
          !alone,
        );
        assert(Buffer.from(saved).includes(audio), 'the same sound');
        assertEquals(await media.fingerprint(path), before);

        const { common } = await parseFile(path);
        assertEquals(common.replaygain_track_gain?.dB, -3.45);
        if (kind === 'title') {
          assertEquals(common.title, 'Song');
          assertEquals((await readTextTags(path)).title, ['Song']);
          // FFmpeg reads no APE tag in an MP3.
          if (!alone) assertEquals(await ffmpegTitle(path), 'Song');
          await writeTags(path, {
            text: snapshot.values,
            expectedText: { title: ['Song'] },
            restoreText: snapshot,
          });
          const undone = await Deno.readFile(path);
          assertEquals(apeBytes(undone), apeBytes(bytes));
          assertEquals(await readTextTags(path), {
            ...await readTextTags(path),
            ...snapshot.values,
          });
          if (alone) assertEquals(undone, bytes);
        }
        if (kind === 'cover') {
          assertEquals(common.picture?.map(({ data }) => Buffer.from(data)), [
            Buffer.from(PNG),
          ]);
        }
        if (kind === 'lyrics') {
          assertEquals(common.lyrics?.[0].text, 'New words');
        }
      });
    }
  });
}

Deno.test('APE tag: removing a field takes it out of both tags', async () => {
  await inFile(
    Buffer.concat([id3(4), audio, apeTag([...words, ...gainItems])]),
    async (path) => {
      await writeTags(path, { text: { artists: null } });
      assertEquals((await readTextTags(path)).artists, null);
      assertEquals(
        Object.keys(itemsOf(await Deno.readFile(path))),
        ['Title', 'Year', ...gainItems.map(([key]) => key)],
      );
    },
  );
});

Deno.test('APE tag: a field shows what the scan shows, and two different values are not touched', async () => {
  const bytes = new Uint8Array(Buffer.concat([
    id3(4),
    audio,
    apeTag([['title', 'Other song'], ['Artist', 'Artist'], ['Genre', 'Rock']]),
  ]));
  await inFile(bytes, async (path) => {
    const tags = await readTextTags(path);
    assertEquals([tags.title, tags.album, tags.genre], [
      ['Other song'],
      ['Album'],
      ['Rock'],
    ]);
    assertEquals((await parseFile(path)).common.title, 'Other song');
    assertEquals(await disagreeingTextFields(path), ['title']);
    const error = await assertRejects(
      () => writeTags(path, changes.title),
      TagWriteRefusedError,
    );
    assertEquals(error.reason, 'tags_disagree');
    assertEquals(await Deno.readFile(path), bytes);
    // The other fields are clear, and one that only APE has goes there too.
    await writeTags(path, { text: { artists: ['Band'], genre: ['Pop'] } });
    const items = itemsOf(await Deno.readFile(path));
    assertEquals([valueOf(items.Artist), valueOf(items.Genre)], [
      'Band',
      'Pop',
    ]);
    assertEquals((await readTextTags(path)).title, ['Other song']);
  });
});

function patched(tag: Uint8Array, change: (tag: Buffer) => void) {
  const copy = Buffer.from(tag);
  change(copy);
  return copy;
}
const plain = apeTag(words);
const damaged: Record<string, Uint8Array> = {
  'a size beyond the file': patched(
    plain,
    (tag) => tag.writeUInt32LE(0x7fffff00, tag.length - 20),
  ),
  'a size that is too small': patched(
    plain,
    (tag) => tag.writeUInt32LE(3, tag.length - 20),
  ),
  'edges that differ': patched(plain, (tag) => tag.writeUInt32LE(9, 16)),
  'a wrong number of items': patched(
    apeTag(words, false),
    (tag) => tag.writeUInt32LE(9, tag.length - 16),
  ),
  'an item beyond the tag': patched(
    plain,
    (tag) => tag.writeUInt32LE(5000, 32),
  ),
  'the same item twice': apeTag([['Title', 'a'], ['TITLE', 'b']]),
  'two tags': Buffer.concat([plain, plain]),
  'an old version': patched(plain, (tag) => {
    tag.writeUInt32LE(1000, 8);
    tag.writeUInt32LE(1000, tag.length - 24);
  }),
};
for (const [name, tag] of Object.entries(damaged)) {
  Deno.test(`APE tag: with ${name} the file stays as it is`, async () => {
    const bytes = new Uint8Array(Buffer.concat([id3(4), audio, tag]));
    await inFile(bytes, async (path) => {
      const error = await assertRejects(
        () => writeTags(path, changes.title),
        TagWriteRefusedError,
      );
      assert(
        (['ape_tag', 'tags_disagree'] as TagRefusal[]).includes(error.reason),
        error.reason,
      );
      assertEquals(await Deno.readFile(path), bytes);
    });
  });
}

Deno.test('APE tag: a song that ends inside a frame is saved as long as it is still recognized', async () => {
  const cut = audio.subarray(0, audio.length - 150);
  const long: Items = [...words, ['Comment', 'long '.repeat(80)]];
  const gain = new Uint8Array(
    Buffer.concat([id3(4), cut, apeTag([...gainItems, long[3]])]),
  );
  await inFile(gain, async (path) => {
    const before = await media.fingerprint(path);
    await writeTags(path, changes.title);
    assertEquals(await media.fingerprint(path), before);
    // It is not the sound alone, so this proves that the tag is untouched.
    assert(before.fingerprint !== null);
    assertEquals((await readTextTags(path)).title, ['Song']);
  });
  // Here the decoder reads on into the item that would change.
  const both = new Uint8Array(Buffer.concat([id3(4), cut, apeTag(long)]));
  await inFile(both, async (path) => {
    const error = await assertRejects(
      () => writeTags(path, changes.title),
      TagWriteRefusedError,
    );
    assertEquals(error.reason, 'cut_end');
    assertEquals(await Deno.readFile(path), both);
  });
});

Deno.test('APE tag: a save that reached one of the two tags is not published', async () => {
  const bytes = new Uint8Array(Buffer.concat([
    id3(4, ['APIC', picture('old')]),
    audio,
    apeTag([...words, cover]),
  ]));
  const write = createTagWriter({ editCopy: () => Promise.resolve() });
  for (const change of Object.values(changes)) {
    await inFile(bytes, async (path) => {
      await assertRejects(() => write(path, change), Error, 'Tag write');
      assertEquals(await Deno.readFile(path), bytes);
    });
  }
});

Deno.test('APE tag: a new cover takes the place of front and back, and leaves other pictures', async () => {
  const other: Items = [
    ['Cover Art (Booklet)', Buffer.from('b.png\0booklet')],
    ['Cover Art (Media)', Buffer.from('m.png\0disc')],
  ];
  const back: [string, Uint8Array] = [
    'Cover Art (Back)',
    cover[1] as Uint8Array,
  ];
  const bytes = Buffer.concat([
    id3(4),
    audio,
    apeTag([...words, cover, other[0], back, other[1]]),
  ]);
  await inFile(bytes, async (path) => {
    await writeTags(path, changes.cover);
    const before = itemsOf(bytes);
    const after = itemsOf(await Deno.readFile(path));
    assertEquals(Object.keys(after), [
      ...words.map(([key]) => key),
      'Cover Art (Front)',
      'Cover Art (Booklet)',
      'Cover Art (Media)',
    ]);
    for (const [key] of other) assertEquals(after[key], before[key]);
  });
});

Deno.test('APE tag: undo also reaches an ID3 tag that came later', async () => {
  const sound = [audio, apeTag([...words, ...gainItems])];
  await inFile(Buffer.concat(sound), async (path) => {
    const snapshot = await snapshotTextTags(path, ['title']);
    await writeTags(path, changes.title);
    // Another program adds a tag with a picture and the title of that moment.
    await Deno.writeFile(
      path,
      Buffer.concat([
        id3Tag(4, [['TIT2', id3Text('Song')], ['APIC', picture('new')]]),
        await Deno.readFile(path),
      ]),
    );
    await writeTags(path, {
      text: snapshot.values,
      expectedText: { title: ['Song'] },
      restoreText: snapshot,
    });
    assertEquals((await readTextTags(path)).title, ['Artist - Song']);
    assertEquals(await disagreeingTextFields(path), []);
    const { native } = await parseFile(path);
    assertEquals(native['ID3v2.4'].map(({ id }) => id), ['APIC']);
    assertEquals(
      apeBytes(await Deno.readFile(path)),
      sound[1].toString('latin1'),
    );
  });
});

Deno.test('APE tag: values that cannot be undone are refused there too', async () => {
  const bytes = new Uint8Array(Buffer.concat([audio, apeTag(words)]));
  for (const title of [[''], [], ['a\0b']]) {
    await inFile(bytes, async (path) => {
      await assertRejects(() => writeTags(path, { text: { title } }), Error);
      assertEquals(await Deno.readFile(path), bytes);
    });
  }
});

Deno.test('APE tag: a picture that no reader recognizes is not replaced, since nobody could keep it', async () => {
  const bytes = new Uint8Array(Buffer.concat([
    id3(4),
    audio,
    apeTag([...words, ['Cover Art (Front)', Buffer.from('x.dat\0unknown')]]),
  ]));
  await inFile(bytes, async (path) => {
    const error = await assertRejects(
      () => writeTags(path, changes.cover),
      TagWriteRefusedError,
    );
    assertEquals(error.reason, 'ape_tag');
    assertEquals(await Deno.readFile(path), bytes);
    await writeTags(path, changes.title);
  });
});

Deno.test('APE tag: undo of several fields brings back the tag, whatever order they had', async () => {
  for (
    const order of [
      ['Artist', 'Title', 'Comment', 'Album'],
      ['Album', 'Comment', 'Title', 'Artist'],
    ]
  ) {
    const bytes = new Uint8Array(Buffer.concat([
      audio,
      apeTag([
        ['Year', '1999'],
        ...order.map((key): [string, string] => [
          key,
          `Old ${key}`,
        ]),
      ]),
    ]));
    await inFile(bytes, async (path) => {
      const fields = ['title', 'artists', 'album'] as const;
      const snapshot = await snapshotTextTags(path, fields);
      await writeTags(path, {
        text: { title: null, artists: null, album: null },
      });
      await writeTags(path, { text: snapshot.values, restoreText: snapshot });
      assertEquals(await Deno.readFile(path), bytes, order.join());
    });
  }
});
