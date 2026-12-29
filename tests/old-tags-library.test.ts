import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { parseFile } from 'music-metadata';
import { createDecisions } from '../src/decisions.ts';
import { imageHash, writeCandidateImage } from '../src/images.ts';
import { createLibraries } from '../src/libraries.ts';
import { embeddedLyrics } from '../src/lyrics.ts';
import { createSaveCheck } from '../src/save-check.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import {
  fieldsChange,
  TagWriteRefusedError,
  tagWriterVersion,
} from '../src/tag-refusal.ts';
import { readTextTags, writeTags } from '../src/tags.ts';
import { createUnify } from '../src/unify.ts';
import {
  apeTag,
  gainItems,
  id3Tag,
  id3Text,
  mpegAudio,
  picture,
  wavFile,
  wavInfo,
} from './helpers/old-tags.ts';

const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));
const variant = (name: string) =>
  new Uint8Array(Buffer.concat([PNG, Buffer.from(name)]));
const audio = await mpegAudio();

/** A library of generated songs, scanned like the server does it. */
async function library(songs: Record<string, Uint8Array>) {
  const dir = await Deno.makeTempDir({ prefix: 'old-tags-library-' });
  const root = `${dir}/music`;
  await Deno.mkdir(`${root}/Album`, { recursive: true });
  const path = (name: string) =>
    `${root}/Album/${name.includes('.') ? name : `${name}.mp3`}`;
  for (const [name, bytes] of Object.entries(songs)) {
    await Deno.writeFile(path(name), bytes);
  }
  const store = await openStore(`${dir}/data`);
  const row = await createLibraries(store).add('Music', root);
  const saveCheck = createSaveCheck({ store, dataDir: `${dir}/data` });
  const scan = (mode?: 'quick') =>
    scanLibrary(store, undefined, undefined, undefined, {
      saveCheck,
      ...(mode ? { mode } : {}),
    });
  const decisions = createDecisions(store);
  const page = async (filters = {}) =>
    (await store.candidates.page({ offset: 0, limit: 50, ...filters })).rows;
  return {
    store,
    row,
    path,
    scan,
    decisions,
    page,
    fixes: () => page({ kind: 'fields', state: 'open' }),
    refused: () => page({ refused: true }),
    async song(name: string) {
      return (await store.catalog.scanFilesSnapshot())
        .find((song) => song.path === path(name))!;
    },
    /** Do all that was accepted. */
    async publish() {
      for (;;) {
        const job = await store.lookups.claimNext('core.unify');
        if (!job) return;
        await createUnify(store)(job, new AbortController().signal);
        await store.lookups.finish(job.id, { state: 'done' });
      }
    },
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
const id3 = (
  title: string,
  n: number,
  ...more: [string, Uint8Array][]
) =>
  id3Tag(4, [
    ['TIT2', id3Text(title)],
    ['TPE1', id3Text('Artist')],
    ['TALB', id3Text('Album')],
    ['TRCK', id3Text(String(n))],
    ...more,
  ]);
/** Different sounds that all end with a complete frame. */
const song = (n: number) =>
  audio.subarray(0, audio.length - Math.round(n * 208.98));

Deno.test('old tags: a fix goes into both tags, and Undo takes it out of both', async () => {
  const bytes = new Uint8Array(Buffer.concat([
    id3('Artist - Song', 1),
    song(1),
    apeTag([['Title', 'Artist - Song'], ...gainItems]),
  ]));
  const s = await library({ 1: bytes });
  try {
    await s.scan();
    const [fix] = await s.fixes();
    assertEquals(fix.refusal, null);
    await s.decisions.accept(fix.id);
    await s.publish();
    assertEquals((await readTextTags(s.path('1'))).title, ['Song']);
    await s.scan();
    // What listeners see is the new title too.
    assertEquals((await s.song('1')).title, 'Song');
    await s.decisions.revert(fix.id);
    await s.publish();
    const undone = Buffer.from(await Deno.readFile(s.path('1')));
    const old = Buffer.from(bytes);
    assertEquals(
      undone.subarray(undone.indexOf('APETAGEX')),
      old.subarray(old.indexOf('APETAGEX')),
    );
    await s.scan();
    assertEquals((await s.song('1')).title, 'Artist - Song');
  } finally {
    await s.close();
  }
});

Deno.test('old tags: a fix starts from the value that Melofon shows, and needs one value', async () => {
  const s = await library({
    'ape only': Buffer.concat([
      id3Tag(4, [['TPE1', id3Text('Artist')]]),
      song(1),
      apeTag([['Title', 'Artist - Seen'], ['Album', 'Album']]),
    ]),
    two: Buffer.concat([
      id3('Artist - Hidden', 2),
      song(2),
      apeTag([['Title', 'Artist - Shown']]),
    ]),
  });
  try {
    await s.scan();
    const fixes = await s.fixes();
    assertEquals(fixes.length, 1);
    assertEquals(fixes[0].entityId, (await s.song('ape only')).id);
    assertEquals(fixes[0].details.fields, {
      ...fixes[0].details.fields as Record<string, unknown>,
      title: {
        ...(fixes[0].details.fields as Record<string, object>).title,
        before: ['Artist - Seen'],
        after: ['Seen'],
      },
    });
    assertEquals((await s.song('two')).title, 'Artist - Shown');
    assertEquals(await s.refused(), []);
  } finally {
    await s.close();
  }
});

Deno.test('old tags: a cover replaces the picture in both tags, and both old ones are kept', async () => {
  const s = await library({
    1: Buffer.concat([
      id3('One', 1, [
        'APIC',
        Buffer.concat([
          Buffer.from('\0image/png\0\x03\0', 'latin1'),
          variant('hidden'),
        ]),
      ]),
      song(1),
      apeTag([[
        'Cover Art (Front)',
        Buffer.concat([Buffer.from('a.png\0'), variant('seen')]),
      ], ...gainItems]),
    ]),
    2: Buffer.concat([
      id3Tag(2, [
        ['TT2', id3Text('Two')],
        ['TP1', id3Text('Artist')],
        ['TAL', id3Text('Album')],
        ['TRK', id3Text('2')],
        [
          'PIC',
          Buffer.concat([Buffer.from('\0PNG\x03\0', 'latin1'), variant('old')]),
        ],
      ]),
      song(2),
    ]),
  });
  try {
    await s.scan();
    const { albumId } = await s.song('1');
    const image = (await writeCandidateImage(s.row, PNG, 'png'))!;
    const [{ id }] = await s.store.candidates.addCandidates([{
      entityType: 'album',
      entityId: albumId!,
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: image.hash,
      imageExt: image.ext,
      libraryId: s.row.id,
      origin: 'fixture',
    }]);
    await s.decisions.accept(id);
    await s.publish();
    assertEquals((await s.store.candidates.proposal(id))!.files, {
      songCount: 2,
      changedCount: 2,
      refused: [],
      waitingCount: 0,
    });
    const { native, common } = await parseFile(s.path('1'));
    const pictures = Object.values(native).flat().filter(({ id }) =>
      /^(APIC|Cover Art)/.test(id)
    );
    assertEquals(
      pictures.map(({ value }) =>
        Buffer.from((value as { data: Uint8Array }).data)
      ),
      [Buffer.from(PNG), Buffer.from(PNG)],
    );
    assertEquals(common.replaygain_track_gain?.dB, -3.45);
    const kept = new Set(
      (await s.store.candidates.candidatesFor('album', albumId!)).map((c) =>
        c.imageHash
      ),
    );
    for (const name of ['hidden', 'seen', 'old']) {
      assert(kept.has(await imageHash(variant(name))), name);
    }
  } finally {
    await s.close();
  }
});

for (
  const [name, tags] of [
    ['both tags', [id3('One', 1)]],
    ['an APE tag alone', []],
  ] as const
) {
  Deno.test(`old tags: lyrics go into ${name} with language and timing, and are one text for listeners`, async () => {
    const s = await library({
      1: Buffer.concat([
        ...tags,
        song(1),
        apeTag([['Title', 'One'], ['Lyrics', 'Old words'], ...gainItems]),
      ]),
    });
    try {
      await s.scan();
      const entry = {
        language: 'eng',
        kind: 'main',
        synced: true,
        lines: [{ start: 1000, text: 'New' }, { start: 2500, text: 'words' }],
      };
      const [{ id }] = await s.store.candidates.addCandidates([{
        entityType: 'song',
        entityId: (await s.song('1')).id,
        kind: 'lyrics',
        source: 'fixture',
        confidence: 'strong',
        imageHash: await imageHash(Buffer.from('New\nwords')),
        imageExt: 'lyrics',
        libraryId: s.row.id,
        origin: 'fixture',
        details: { lyrics: { origin: 'online', entry } },
      }]);
      await s.decisions.accept(id);
      await s.publish();
      const lyrics = embeddedLyrics(await parseFile(s.path('1')));
      assertEquals(
        lyrics.map(({ entry: { language, synced, lines } }) => ({
          language,
          synced,
          lines: lines.map(({ start, text }) => ({ start, text })),
        })),
        [{ language: 'eng', synced: true, lines: entry.lines }],
      );
    } finally {
      await s.close();
    }
  });
}

Deno.test('old tags: a song from an early iTunes gets its fix and Undo', async () => {
  const s = await library({
    1: Buffer.concat([
      id3Tag(2, [
        ['TT2', id3Text('Artist - Song')],
        ['TP1', id3Text('Artist')],
        ['TAL', id3Text('Album')],
        ['COM', Buffer.from('\0engiTunNORM\0 000002A1', 'latin1')],
        [
          'PIC',
          Buffer.concat([Buffer.from('\0PNG\x03\0', 'latin1'), variant('own')]),
        ],
      ]),
      song(1),
    ]),
  });
  try {
    await s.scan();
    const [fix] = await s.fixes();
    assertEquals(fix.refusal, null);
    await s.decisions.accept(fix.id);
    await s.publish();
    await s.scan();
    assertEquals((await s.song('1')).title, 'Song');
    await s.decisions.revert(fix.id);
    await s.publish();
    assertEquals((await readTextTags(s.path('1'))).title, ['Artist - Song']);
  } finally {
    await s.close();
  }
});

Deno.test('old tags: what an older writer refused is asked again by the next scan, also a quick one', async () => {
  const chapter = Buffer.concat([
    Buffer.from('ch1\0\0\0\0\0\0\0\0\xc8', 'latin1'),
    Buffer.alloc(8, 255),
    id3Tag(4, [['WXXX', Buffer.from('\0\0http://example.invalid', 'latin1')]])
      .subarray(10),
  ]);
  const s = await library({
    1: Buffer.concat([id3('Artist - One', 1), song(1), apeTag(gainItems)]),
    2: Buffer.concat([id3('Artist - Two', 2, ['CHAP', chapter]), song(2)]),
  });
  try {
    await s.scan();
    // As the version before left it.
    for (const fix of await s.page({ kind: 'fields' })) {
      const file = await Deno.stat(
        (await s.store.catalog.getSong(fix.entityId))!.path,
      );
      await s.store.saves.remember(fix.entityId, fieldsChange(fix.imageHash), {
        size: file.size,
        mtimeMs: file.mtime!.getTime(),
        writer: tagWriterVersion - 1,
        reason: 'unrelated_tag',
      });
    }
    // Until somebody asked again, nothing is promised.
    assertEquals([(await s.fixes()).length], [0]);
    await s.scan('quick');
    assertEquals(
      (await s.fixes()).map(({ entityId }) => entityId),
      [(await s.song('1')).id],
    );
    assertEquals(
      (await s.refused()).map(({ refusal }) => refusal!.code),
      ['chapters'],
    );
  } finally {
    await s.close();
  }
});

Deno.test('old tags: a song that an older writer left out of its album cover offers the choice again', async () => {
  const s = await library({
    1: Buffer.concat([
      id3('One', 1, ['APIC', picture('own')]),
      song(1),
      apeTag(gainItems),
    ]),
    2: Buffer.concat([id3('Two', 2), song(2)]),
  });
  try {
    await s.scan();
    const { albumId, id: songId } = await s.song('1');
    const image = (await writeCandidateImage(s.row, PNG, 'png'))!;
    const [{ id }] = await s.store.candidates.addCandidates([{
      entityType: 'album',
      entityId: albumId!,
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: image.hash,
      imageExt: image.ext,
      libraryId: s.row.id,
      origin: 'fixture',
    }]);
    // The version before refused song 1.
    const file = await Deno.stat(s.path('1'));
    await s.decisions.accept(id);
    const job = (await s.store.lookups.claimNext('core.unify'))!;
    await createUnify(s.store, {
      writeTags: (path, ...rest) =>
        path.endsWith(songId)
          ? Promise.reject(new TagWriteRefusedError('old', 'ape_tag'))
          : writeTags(path, ...rest),
    })(job, new AbortController().signal);
    await s.store.lookups.finish(job.id, { state: 'done' });
    assertEquals(
      (await s.store.candidates.proposal(id))!.files!.changedCount,
      1,
    );
    await s.scan('quick');
    const open = async () =>
      (await s.page({ kind: 'cover', state: 'open' })).filter((c) =>
        !c.details.preserved
      );
    assertEquals(await open(), []);
    await s.store.saves.remember(songId, 'cover', {
      size: file.size,
      mtimeMs: file.mtime!.getTime(),
      writer: tagWriterVersion - 1,
      reason: 'ape_tag',
    });
    await s.scan('quick');
    const [again] = await open();
    assertEquals(again.imageHash, image.hash);
    await s.decisions.accept(again.id);
    await s.publish();
    assertEquals(
      Buffer.from((await parseFile(s.path('1'))).common.picture![0].data),
      Buffer.from(PNG),
    );
  } finally {
    await s.close();
  }
});

/** Different sounds, so that no song is taken for another. */
const wav = (n: number, ...chunks: [string, Uint8Array][]) =>
  new Uint8Array(wavFile(chunks, 44100 + n * 200));
const info = (title: string): [string, Uint8Array] => [
  'LIST',
  wavInfo([['INAM', title], ['IART', 'Artist'], ['IPRD', 'Album']]),
];

Deno.test('WAV: a library song gets its fix, and Undo gives back the very same file', async () => {
  const bytes = wav(1, ['bext', new Uint8Array(602)], info('Artist - Song'));
  const s = await library({ '1.wav': bytes });
  try {
    await s.scan();
    const [fix] = await s.fixes();
    assertEquals(fix.refusal, null);
    await s.decisions.accept(fix.id);
    await s.publish();
    await s.scan();
    const { title, id } = await s.song('1.wav');
    assertEquals([title, id], ['Song', fix.entityId]);
    await s.decisions.revert(fix.id);
    await s.publish();
    assertEquals(await Deno.readFile(s.path('1.wav')), bytes);
  } finally {
    await s.close();
  }
});

Deno.test('WAV: songs from before the update get their first suggestions from any scan, once', async () => {
  const s = await library({
    '1.wav': wav(1, info('Artist - One')),
    '2.wav': wav(2, info('Two')),
    '3.wav': wav(3, info('Artist - Three'), info('Artist - Three')),
  });
  try {
    // The version before never looked for fixes in a WAV.
    const { saves, candidates } = s.store;
    const { lookedAt } = saves;
    const { reconcileFields } = candidates;
    saves.lookedAt = () => Promise.resolve();
    candidates.reconcileFields = () => Promise.resolve([]);
    await s.scan();
    assertEquals(await s.page({ kind: 'fields' }), []);
    saves.lookedAt = lookedAt;
    let looks = 0;
    candidates.reconcileFields = (...args) => {
      looks++;
      return reconcileFields(...args);
    };
    await s.scan('quick');
    assertEquals(looks, 3);
    assertEquals(
      (await s.fixes()).map(({ entityId }) => entityId),
      [(await s.song('1.wav')).id],
    );
    assertEquals(
      (await s.refused()).map(({ refusal }) => refusal!.code),
      ['wav_tags'],
    );
    await s.scan('quick');
    assertEquals(looks, 3);
  } finally {
    await s.close();
  }
});

Deno.test('WAV: an album cover and lyrics go into its songs', async () => {
  const s = await library({
    '1.wav': wav(1, info('One')),
    '2.wav': wav(2, [
      'id3 ',
      id3('Two', 2, [
        'APIC',
        Buffer.concat([
          Buffer.from('\0image/png\0\x03\0', 'latin1'),
          variant('own'),
        ]),
      ]),
    ]),
    '3.wav': wav(3),
  });
  try {
    await s.scan();
    const { albumId, id: songId } = await s.song('1.wav');
    const image = (await writeCandidateImage(s.row, PNG, 'png'))!;
    const [{ id }] = await s.store.candidates.addCandidates([{
      entityType: 'album',
      entityId: albumId!,
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: image.hash,
      imageExt: image.ext,
      libraryId: s.row.id,
      origin: 'fixture',
    }, {
      entityType: 'song',
      entityId: songId,
      kind: 'lyrics',
      source: 'fixture',
      confidence: 'strong',
      imageHash: await imageHash(Buffer.from('Words')),
      imageExt: 'lyrics',
      libraryId: s.row.id,
      origin: 'fixture',
      details: {
        lyrics: {
          origin: 'online',
          entry: {
            language: 'eng',
            kind: 'main',
            synced: false,
            lines: [{ text: 'Words' }],
          },
        },
      },
    }]);
    await s.decisions.accept(id);
    const [lyrics] = await s.page({ kind: 'lyrics' });
    await s.decisions.accept(lyrics.id);
    await s.publish();
    const { files } = (await s.store.candidates.proposal(id))!;
    assertEquals([files!.changedCount, files!.refused], [files!.songCount, []]);
    const meta = await parseFile(s.path('1.wav'));
    assertEquals(
      [
        meta.common.title,
        Buffer.from(meta.common.picture![0].data),
        embeddedLyrics(meta).map(({ entry }) => entry.lines[0].text),
      ],
      ['One', Buffer.from(PNG), ['Words']],
    );
    const kept = await s.store.candidates.candidatesFor('album', albumId!);
    const own = await imageHash(variant('own'));
    if ((await s.song('2.wav')).albumId === albumId) {
      assert(kept.some((c) => c.imageHash === own));
    }
  } finally {
    await s.close();
  }
});

Deno.test('FLAC: a library song with an ID3 tag in front gets its fix in both, and Undo', async () => {
  const flac = await Deno.readFile('tests/fixtures/media/clip.flac');
  const s = await library({
    '1.flac': Buffer.concat([id3('Artist - Song', 1), flac]),
  });
  const path = s.path('1.flac');
  try {
    // The same title in FLAC's own comments, as a tagger for both leaves it.
    const plain = `${path}.plain`;
    await Deno.writeFile(plain, flac);
    await writeTags(plain, {
      text: { title: ['Artist - Song'], artists: ['Artist'], album: ['Album'] },
    });
    await Deno.writeFile(
      path,
      Buffer.concat([id3('Artist - Song', 1), await Deno.readFile(plain)]),
    );
    await Deno.remove(plain);
    await s.scan();
    const [fix] = await s.fixes();
    assertEquals(fix.refusal, null);
    const titles = async () =>
      Object.values((await parseFile(path)).native).flat()
        .filter(({ id }) => /^(TIT2|TITLE)$/.test(id)).map(({ value }) =>
          value
        );
    await s.decisions.accept(fix.id);
    await s.publish();
    assertEquals(await titles(), ['Song', 'Song']);
    await s.scan();
    assertEquals((await s.song('1.flac')).title, 'Song');
    await s.decisions.revert(fix.id);
    await s.publish();
    assertEquals(await titles(), ['Artist - Song', 'Artist - Song']);
  } finally {
    await s.close();
  }
});
