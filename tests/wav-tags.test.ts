import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { Buffer } from 'node:buffer';
import { parseFile } from 'music-metadata';
import { Demuxer } from 'node-av';
import { assemble } from '../src/mp3-parts.ts';
import { createMedia } from '../src/media.ts';
import { TagWriteRefusedError } from '../src/tag-refusal.ts';
import { accountForWav, onlyTagsDiffer } from '../src/wav-account.ts';
import { wavParts, wavWithTags } from '../src/wav-parts.ts';
import {
  assertScanReads,
  createTagWriter,
  disagreeingTextFields,
  readTextTags,
  snapshotTextTags,
  type TagChange,
  writeTags,
} from '../src/tags.ts';
import {
  id3Tag,
  id3Text,
  type StoredFrame,
  wavFile,
  wavInfo,
} from './helpers/old-tags.ts';
import { privateCopies } from './helpers/private-copies.ts';

const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));
const media = createMedia();
const latin1 = (text: string) => Buffer.from(text, 'latin1');
type Chunk = [id: string, data: Uint8Array];

const info: [string, string][] = [
  ['INAM', 'Artist - Song'],
  ['IART', 'Artist'],
  ['ICMT', 'Recorded at home'],
  ['IENG', 'Engineer'],
  ['ICRD', '1999-05-01'],
  ['IGNR', 'Rock'],
  ['ISFT', 'Recorder 1.0'],
];
const frames: StoredFrame[] = [
  ['TIT2', id3Text('Artist - Song')],
  ['TPE1', id3Text('Artist')],
  ['TYER', id3Text('1999')],
  ['TXXX', id3Text('REPLAYGAIN_TRACK_GAIN\0-3.45 dB')],
  ['PRIV', latin1('owner\0data')],
];
const INFO: Chunk = ['LIST', wavInfo(info)];
const ID3: Chunk = ['id3 ', id3Tag(3, frames)];
/** What recorders and editors keep beside the sound. */
const studio: Chunk[] = [
  ['bext', Buffer.concat([latin1('Scene 4, take 2'), Buffer.alloc(588, 1)])],
  ['iXML', latin1('<BWFXML><NOTE>odd</NOTE></BWFXML>')],
  [
    'cue ',
    latin1('\x01\0\0\0\x01\0\0\0\x10\0\0\0data\0\0\0\0\0\0\0\0\x10\0\0\0'),
  ],
  ['LIST', latin1('adtllabl\x0b\0\0\0\x01\0\0\0Marker\0\0')],
  ['smpl', Buffer.alloc(36, 7)],
  ['fact', latin1('\x22\x56\0\0')],
  ['JUNK', Buffer.alloc(27)],
  ['xyz1', latin1('odd')],
];

/** A walk of our own over the chunks. */
function chunksOf(bytes: Uint8Array): [string, string][] {
  const file = Buffer.from(bytes);
  assertEquals(file.toString('latin1', 0, 4), 'RIFF');
  const end = Math.min(file.length, 8 + file.readUInt32LE(4));
  const result: [string, string][] = [];
  for (let at = 12; at + 8 <= end && file[at];) {
    const size = file.readUInt32LE(at + 4);
    result.push([
      file.toString('latin1', at, at + 4),
      file.toString('latin1', at + 8, at + 8 + size),
    ]);
    at += 8 + size + size % 2;
  }
  return result;
}
const isTag = ([id, data]: [string, string]) =>
  id === 'id3 ' || id === 'ID3 ' || id === 'LIST' && data.startsWith('INFO');
const infoOf = (bytes: Uint8Array) => {
  const list = chunksOf(bytes).find(([, data]) => data.startsWith('INFO'));
  if (!list) return null;
  const data = Buffer.from(list[1], 'latin1');
  const result: Record<string, string> = {};
  for (let at = 4; at < data.length;) {
    const size = data.readUInt32LE(at + 4);
    result[data.toString('latin1', at, at + 4)] = data.toString(
      'utf8',
      at + 8,
      at + 8 + size,
    ).replace(/\0+$/, '');
    at += 8 + size + size % 2;
  }
  return result;
};

async function inFile(
  bytes: Uint8Array,
  run: (path: string, bytes: Uint8Array) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'wav-tags-' });
  try {
    await Deno.writeFile(`${dir}/song.wav`, bytes);
    await run(`${dir}/song.wav`, new Uint8Array(bytes));
    assertEquals([...Deno.readDirSync(dir)].map(({ name }) => name), [
      'song.wav',
    ]);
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

const changes: Record<string, TagChange> = {
  title: { text: { title: ['Šong'] } },
  cover: { picture: { bytes: PNG, mime: 'image/png' } },
  lyrics: { lyrics: { text: 'New words', lang: 'eng' } },
};

/** RIFF names less than the file has. */
const behind = (file: Uint8Array, data: string) =>
  Buffer.concat([file, latin1(data)]);
/** The last chunk is odd, and its padding byte was forgotten. */
const unpadded = (chunks: Chunk[]) => {
  const file = wavFile([...chunks, ['xyz2', latin1('abc')]]);
  return file.subarray(0, file.length - 1);
};
const infoFirst = () => {
  const [, ...rest] = chunksOf(wavFile());
  const [format] = chunksOf(wavFile());
  const body = Buffer.concat(
    [format, ['LIST', INFO[1]] as const, ...rest, ...studio].map(
      ([id, data]) => {
        const bytes = typeof data === 'string' ? latin1(data) : data;
        const head = Buffer.alloc(8);
        head.write(id, 'latin1');
        head.writeUInt32LE(bytes.length, 4);
        return Buffer.concat([head, bytes, Buffer.alloc(bytes.length % 2)]);
      },
    ),
  );
  const head = latin1('RIFF\0\0\0\0WAVE');
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
};

/** `exact`: undo of the title gives back the file byte for byte. */
const songs: Record<string, { file: Uint8Array; exact: boolean }> = {
  'no tags': { file: wavFile(), exact: true },
  'no tags, studio chunks': { file: wavFile(studio), exact: true },
  'INFO': { file: wavFile([INFO]), exact: true },
  'INFO in front, studio chunks': { file: infoFirst(), exact: true },
  'INFO between studio chunks': {
    file: wavFile([...studio, INFO, ...studio]),
    exact: true,
  },
  'INFO, data behind RIFF': {
    file: behind(wavFile([INFO]), 'somebody left this here'),
    exact: true,
  },
  'INFO, empty space': {
    file: (() => {
      const file = Buffer.concat([wavFile([INFO]), Buffer.alloc(100)]);
      file.writeUInt32LE(file.length - 8, 4);
      return file;
    })(),
    exact: true,
  },
  'INFO, no last padding byte': { file: unpadded([INFO]), exact: true },
  'ID3v2.3': { file: wavFile([ID3]), exact: false },
  'ID3v2.2, chunk in capitals': {
    file: wavFile([[
      'ID3 ',
      id3Tag(2, [
        ['TT2', id3Text('Artist - Song')],
        ['TP1', id3Text('Artist')],
        ['TXX', id3Text('REPLAYGAIN_TRACK_GAIN\0-3.45 dB')],
      ]),
    ]]),
    exact: false,
  },
  'ID3 and INFO, studio chunks': {
    file: wavFile([...studio, ID3, INFO]),
    exact: false,
  },
};

for (const [name, { file, exact }] of Object.entries(songs)) {
  Deno.test(`WAV with ${name}: a save changes its tag only, and undo takes it back`, async () => {
    for (const [kind, change] of Object.entries(changes)) {
      await inFile(file, async (path, bytes) => {
        const [print, seen] = [
          await media.fingerprint(path),
          (await parseFile(path)).common,
        ];
        const snapshot = await snapshotTextTags(path, ['title']);
        await writeTags(path, change);
        const saved = await Deno.readFile(path);
        const label = `${name}, ${kind}`;
        assertEquals(await media.fingerprint(path), print, label);
        const before = chunksOf(bytes);
        const after = chunksOf(saved);
        assertEquals(
          after.filter((chunk) => !isTag(chunk)),
          before.filter((chunk) => !isTag(chunk)),
          label,
        );
        const { INAM: _, ...old } = infoOf(bytes) ?? {};
        const { INAM, ...others } = infoOf(saved) ?? {};
        assertEquals(others, old, label);
        if (infoOf(bytes)) {
          assertEquals(INAM, kind === 'title' ? 'Šong' : 'Artist - Song');
        }
        const hasId3 = after.some(([id]) => /^id3 $/i.test(id));
        assertEquals(
          hasId3,
          kind !== 'title' || !infoOf(bytes) ||
            before.some(([id]) => /^id3 $/i.test(id)),
        );

        const { common } = await parseFile(path);
        const told = await ffmpeg(path);
        if (kind === 'title') {
          assertEquals([common.title, told.title], ['Šong', 'Šong']);
          assertEquals((await readTextTags(path)).title, ['Šong']);
        } else {
          assertEquals(common.title, seen.title);
          // The new ID3 tag repeats what a player may look for only there.
          if (infoOf(bytes)) assertEquals(told.artist, 'Artist');
        }
        for (const key of ['artist', 'genre', 'comment'] as const) {
          assertEquals(common[key], seen[key], `${label}: ${key}`);
        }
        // That reader misses the gain in the oldest tag, and finds it later.
        if (hasId3 && before.some(([id]) => /^id3 $/i.test(id))) {
          assertEquals(common.replaygain_track_gain?.dB, -3.45);
        }
        if (kind === 'cover') {
          assertEquals(common.picture?.map(({ data }) => Buffer.from(data)), [
            Buffer.from(PNG),
          ]);
        }
        if (kind === 'lyrics') {
          assertEquals(common.lyrics?.[0].text, 'New words');
        }
        assertEquals(await disagreeingTextFields(path), []);
        if (kind !== 'title') return;
        await writeTags(path, {
          text: snapshot.values,
          expectedText: { title: ['Šong'] },
          restoreText: snapshot,
        });
        assertEquals(
          (await readTextTags(path)).title,
          snapshot.values.title,
        );
        assertEquals(infoOf(await Deno.readFile(path)), infoOf(bytes));
        if (exact) assertEquals(await Deno.readFile(path), bytes, label);
      });
    }
  });
}

Deno.test('WAV: undo reaches an ID3 tag that a cover brought in between', async () => {
  await inFile(wavFile([INFO]), async (path, bytes) => {
    const snapshot = await snapshotTextTags(path, ['title']);
    await writeTags(path, changes.title);
    await writeTags(path, changes.cover);
    await writeTags(path, {
      text: snapshot.values,
      expectedText: { title: ['Šong'] },
      restoreText: snapshot,
    });
    assertEquals(infoOf(await Deno.readFile(path)), infoOf(bytes));
    const { common, native } = await parseFile(path);
    assertEquals([common.title, common.picture?.length], ['Artist - Song', 1]);
    assert(
      native['ID3v2.4'].some(({ id, value }) =>
        id === 'TIT2' && value === 'Artist - Song'
      ),
    );
  });
});

Deno.test('WAV: a field goes where its kind of tag can hold it', async () => {
  // INFO has names for these, and lacks them here.
  await inFile(
    wavFile([['LIST', wavInfo([['INAM', 'Song']])]]),
    async (path) => {
      await writeTags(path, {
        text: { artists: ['Band'], genre: ['Pop'], trackNumber: ['3'] },
      });
      assertEquals(infoOf(await Deno.readFile(path)), {
        INAM: 'Song',
        IART: 'Band',
        IGNR: 'Pop',
        ITRK: '3',
      });
      // It has none for the album artist, so ID3 comes in and repeats the rest.
      await writeTags(path, { text: { albumArtists: ['All'], genre: null } });
      assertEquals(await readTextTags(path), {
        title: ['Song'],
        artists: ['Band'],
        album: null,
        albumArtists: ['All'],
        genre: null,
        trackNumber: ['3'],
      });
      assertEquals((await ffmpeg(path)).album_artist, 'All');
    },
  );
});

const riff = (file: Uint8Array, size: number) => {
  const copy = Buffer.from(file);
  copy.writeUInt32LE(size >>> 0, 4);
  return copy;
};
const large = (id: string) => {
  const copy = Buffer.from(wavFile([INFO]));
  copy.write(id, 'latin1');
  return copy;
};
const entry = (id: string, bytes: Uint8Array) => {
  const head = Buffer.alloc(8);
  head.write(id, 'latin1');
  head.writeUInt32LE(bytes.length, 4);
  return Buffer.concat([head, bytes, Buffer.alloc(bytes.length % 2)]);
};
const list = (...entries: Uint8Array[]): Chunk => [
  'LIST',
  Buffer.concat([latin1('INFO'), ...entries]),
];
const withPadding = (() => {
  const file = Buffer.from(wavFile([['xyz1', latin1('odd')], INFO]));
  file[file.indexOf('xyz1') + 11] = 0x41;
  return file;
})();
const refused: Record<string, [string, Uint8Array]> = {
  'a size of 64 bits': ['wav_size', large('RF64')],
  'another large size': ['wav_size', large('BW64')],
  'the other byte order': ['wav_size', large('RIFX')],
  'no size, like after a crash': ['wav_size', riff(wavFile([INFO]), 0)],
  'a size like from a stream': ['wav_size', riff(wavFile([INFO]), -1)],
  'a size beyond its end': [
    'wav_size',
    riff(wavFile([INFO]), wavFile([INFO]).length),
  ],
  'a chunk that is cut off': [
    'wav_size',
    wavFile([INFO]).subarray(0, wavFile([INFO]).length - 9),
  ],
  'two INFO lists': ['wav_tags', wavFile([INFO, INFO])],
  'two ID3 tags': ['wav_tags', wavFile([ID3, ID3])],
  'an ID3 chunk without a tag': [
    'wav_tags',
    wavFile([['id3 ', latin1('nothing')]]),
  ],
  'data behind the ID3 tag': [
    'unknown_data',
    wavFile([['id3 ', Buffer.concat([ID3[1], latin1('more')])]]),
  ],
  'an INFO entry that leaves its list': [
    'wav_tags',
    wavFile([list(entry('INAM', latin1('One\0')).subarray(0, 10))]),
  ],
  'letters of an unknown encoding': [
    'wav_text',
    wavFile([list(entry('INAM', latin1('Ångström\0')))]),
  ],
  'two different titles': [
    'tags_disagree',
    wavFile([ID3, list(entry('INAM', latin1('Other\0')))]),
  ],
  'data in a padding byte': ['unknown_data', withPadding],
};
for (const [name, [reason, file]] of Object.entries(refused)) {
  Deno.test(`WAV with ${name} stays as it is`, async () => {
    await inFile(file, async (path, bytes) => {
      const error = await assertRejects(
        () => writeTags(path, changes.title),
        TagWriteRefusedError,
      );
      assertEquals(error.reason, reason);
      assertEquals(await Deno.readFile(path), bytes);
      // Looking at it is no failure either.
      await readTextTags(path);
      await disagreeingTextFields(path);
    });
  });
}

Deno.test('WAV: INFO refuses several values, and unreadable letters only where they are', async () => {
  await inFile(wavFile([INFO]), async (path, bytes) => {
    const error = await assertRejects(
      () => writeTags(path, { text: { artists: ['One', 'Two'] } }),
      TagWriteRefusedError,
    );
    assertEquals(error.reason, 'wav_text');
    assertEquals(await Deno.readFile(path), bytes);
  });
  const file = wavFile([
    list(entry('INAM', latin1('Song\0')), entry('ICMT', latin1('caf\xe9\0'))),
  ]);
  await inFile(file, async (path) => {
    await writeTags(path, changes.title);
    assert(
      Buffer.from(await Deno.readFile(path)).includes(latin1('caf\xe9\0')),
    );
  });
});

Deno.test('WAV: one line of INFO agrees with several values as far as it can, and keeps its way to say it', async () => {
  const tag = id3Tag(4, [
    ['TIT2', id3Text('Song')],
    ['TPE1', id3Text('One\0Two')],
    ['TRCK', id3Text('4/12')],
  ]);
  for (
    const [line, track, expected] of [
      ['One', '4/12', 'Three'],
      ['One, Two', '4', 'Three, Four'],
      ['One / Two', '4', 'Three / Four'],
      ['One Two', '4/12', 'Three Four'],
    ]
  ) {
    const file = wavFile([
      ['id3 ', tag],
      ['LIST', wavInfo([['IART', line], ['IPRT', track]])],
    ]);
    await inFile(file, async (path) => {
      assertEquals(await disagreeingTextFields(path), []);
      const snapshot = await snapshotTextTags(path, ['artists']);
      await writeTags(path, { text: { artists: ['Three', 'Four'] } });
      assertEquals(infoOf(await Deno.readFile(path)), {
        IART: expected,
        IPRT: track,
      });
      assertEquals((await readTextTags(path)).artists, ['Three', 'Four']);
      await writeTags(path, {
        text: snapshot.values,
        restoreText: snapshot,
      });
      assertEquals(infoOf(await Deno.readFile(path)), infoOf(file));
    });
  }
  // Only the second of them, or another track, is something else.
  await inFile(
    wavFile([
      ['id3 ', tag],
      ['LIST', wavInfo([['IART', 'Two'], ['ITRK', '5']])],
    ]),
    async (path) =>
      assertEquals(await disagreeingTextFields(path), [
        'artists',
        'trackNumber',
      ]),
  );
});

Deno.test('WAV: the account sees every loss, however the writer came to it', async () => {
  const account = async (file: Uint8Array) => {
    let result!: Awaited<ReturnType<typeof accountForWav>>;
    await inFile(file, async (path) => {
      result = await accountForWav(path);
    });
    return result;
  };
  const cue: Chunk = ['cue ', Buffer.alloc(28, 3)];
  const song = behind(wavFile([cue, INFO, ['xyz1', latin1('odd')]]), 'left');
  const before = await account(song);
  const titled = info.map(([id, text]): [string, string] => [
    id,
    id === 'INAM' ? 'Song' : text,
  ]);
  const same = async (file: Uint8Array, hasId3 = false) =>
    onlyTagsDiffer(before, await account(file), (id) => id === 'INAM', hasId3);
  const saved = (chunks: Chunk[], end = 'left') => behind(wavFile(chunks), end);
  const odd: Chunk = ['xyz1', latin1('odd')];
  const list: Chunk = ['LIST', wavInfo(titled)];
  assert(await same(saved([cue, list, odd])));
  assert(await same(saved([cue, list, odd, ID3]), true));
  for (
    const [name, file, hasId3] of [
      ['a chunk is gone', saved([list, odd]), false],
      ['chunks changed places', saved([odd, list, cue]), false],
      [
        'a byte is different',
        saved([cue, list, ['xyz1', latin1('odt')]]),
        false,
      ],
      ['a chunk was cut', saved([cue, list, ['xyz1', latin1('od')]]), false],
      ['a chunk is new', saved([cue, list, odd, odd]), false],
      ['the end is gone', wavFile([cue, list, odd]), false],
      ['the end is different', saved([cue, list, odd], 'lost'), false],
      [
        'a comment is gone',
        saved([
          cue,
          ['LIST', wavInfo(titled.filter(([id]) => id !== 'ICMT'))],
          odd,
        ]),
        false,
      ],
      ['the INFO list is gone', saved([cue, odd]), false],
      ['the ID3 tag is not there', saved([cue, list, odd]), true],
      ['an ID3 tag nobody asked for', saved([cue, list, odd, ID3]), false],
      [
        'RIFF names another size',
        (() => {
          const file = Buffer.from(wavFile([cue, list, odd]));
          file.writeUInt32LE(file.length, 4);
          return file;
        })(),
        false,
      ],
    ] as [string, Uint8Array, boolean][]
  ) assertEquals(await same(file, hasId3), false, name);
  await inFile(
    withPadding,
    (path) =>
      assertRejects(() => accountForWav(path), Error, 'padding').then(() => {}),
  );
});

Deno.test('WAV: a tag that would make it too large for its format is refused', async () => {
  await inFile(wavFile([INFO]), async (path) => {
    const parts = await wavParts(path);
    // As if its sound had almost 4 GB.
    const more = 0xffffffff - 44_300;
    const grown = {
      ...parts,
      chunks: parts.chunks.map((chunk) =>
        chunk.id === 'data' ? { ...chunk, end: chunk.end + more - 500 } : chunk
      ),
    };
    wavWithTags(grown, { id3: null, info: null });
    const error = assertThrows(
      () => wavWithTags(grown, { id3: new Uint8Array(1000), info: null }),
      TagWriteRefusedError,
    );
    assertEquals(error.reason, 'wav_size');
  });
});

Deno.test('WAV: the scan must read what was saved', async () => {
  await inFile(wavFile([INFO]), async (path) => {
    const meta = await parseFile(path);
    assertScanReads(meta, { title: ['Artist - Song'], album: null });
    for (
      const text of [{ title: ['Song'] }, { title: null }, { album: ['A'] }]
    ) {
      assertThrows(() => assertScanReads(meta, text), Error, 'The scan');
    }
  });
});

Deno.test('WAV: a new ID3 tag repeats the text, but nothing that would read differently there', async () => {
  const idsOf = async (path: string) =>
    (await parseFile(path)).native['ID3v2.4'].map(({ id, value }) =>
      id === 'APIC' ? id : `${id} ${value}`
    ).sort();
  await inFile(wavFile([INFO]), async (path) => {
    await writeTags(path, changes.cover);
    assertEquals(await idsOf(path), [
      'APIC',
      'TCON Rock',
      'TDRC 1999-05-01',
      'TIT2 Artist - Song',
      'TPE1 Artist',
    ]);
  });
  // Also under the other names that INFO has for the same.
  const alias = wavInfo([
    ['TITL', 'Song'],
    ['IRPD', 'Album'],
    ['GNRE', 'Rock'],
    ['IPRT', '4/12'],
  ]);
  await inFile(wavFile([['LIST', alias]]), async (path) => {
    await writeTags(path, changes.cover);
    assertEquals(await idsOf(path), [
      'APIC',
      'TALB Album',
      'TCON Rock',
      'TIT2 Song',
      'TRCK 4/12',
    ]);
  });
  const other = wavInfo([['INAM', 'Song'], ['IGNR', '17'], ['ICRD', 'May']]);
  await inFile(wavFile([['LIST', other]]), async (path) => {
    await writeTags(path, changes.cover);
    assertEquals(await idsOf(path), ['APIC', 'TIT2 Song']);
    assertEquals((await parseFile(path)).common.genre, ['17']);
  });
});

Deno.test('WAV: a save that loses anything on the way is not published', async () => {
  const song = wavFile([...studio, INFO, ID3]);
  for (let lost = 1; lost < studio.length + 5; lost++) {
    const write = createTagWriter({
      assemble: (target, source, parts) =>
        assemble(
          target,
          source,
          parts.filter((_, at) => at !== lost),
        ),
    });
    await inFile(song, async (path, bytes) => {
      await assertRejects(() => write(path, changes.title), Error);
      assertEquals(await Deno.readFile(path), bytes, `part ${lost}`);
    });
  }
});

Deno.test('WAV: undo of several fields brings back the file, whatever order they had', async () => {
  const orders = [
    ['IART', 'INAM', 'ICMT', 'IPRD'],
    ['IPRD', 'ICMT', 'INAM', 'IART'],
    ['INAM', 'IPRD', 'IART', 'ICMT'],
  ];
  for (const order of orders) {
    const file = wavFile([[
      'LIST',
      wavInfo(order.map((id) => [id, `Old ${id}`])),
    ]]);
    for (const value of [null, ['New']]) {
      await inFile(file, async (path, bytes) => {
        const fields = ['title', 'artists', 'album'] as const;
        const snapshot = await snapshotTextTags(path, fields);
        await writeTags(path, {
          text: { title: value, artists: value, album: value },
        });
        await writeTags(path, {
          text: snapshot.values,
          restoreText: snapshot,
        });
        assertEquals(await Deno.readFile(path), bytes, order.join());
      });
    }
  }
});

Deno.test('WAV: undo also takes back the padding byte that a new ID3 tag needed', async () => {
  const counted = unpadded([]);
  const uncounted = Buffer.from(counted);
  uncounted.writeUInt32LE(uncounted.length - 8, 4);
  for (
    const file of [
      counted,
      uncounted,
      behind(uncounted, 'left here'),
      wavFile([['xyz2', latin1('abc')]]),
    ]
  ) {
    await inFile(file, async (path, bytes) => {
      const snapshot = await snapshotTextTags(path, ['title']);
      await writeTags(path, changes.title);
      assertEquals((await parseFile(path)).common.title, 'Šong');
      await writeTags(path, { text: snapshot.values, restoreText: snapshot });
      assertEquals(await Deno.readFile(path), bytes);
    });
  }
});

Deno.test('WAV: every private copy of a save can be found by who asked for it', async () => {
  for (const file of [wavFile([INFO, ID3]), wavFile([ID3])]) {
    await inFile(file, async (path) => {
      const copies = await privateCopies(() =>
        writeTags(path, { ...changes.title, copiesOf: 'asked' })
      );
      // The song, its tag as a song, and the copy which is changed.
      assertEquals(copies.length, 3);
      assertEquals(copies.filter((n) => !n.startsWith('.tags-asked.')), []);
    });
  }
});
