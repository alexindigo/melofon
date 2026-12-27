import { assert, assertEquals, assertRejects } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createState } from '../src/state.ts';
import { openStore } from '../src/store/index.ts';
import { tagged } from './helpers/tagged.ts';
import {
  acquireCleanupTags,
  CleanupAcquisitionError,
  createCleanup,
  declinedFieldEdits,
  fieldFixHash,
  textTagsFromMetadata,
} from '../src/cleanup.ts';
import { createNotify } from '../src/notify.ts';
import { readTextTags, snapshotTextTags, writeTags } from '../src/tags.ts';
import type { FieldFixes, TextField } from '../src/cleanup-rules.ts';
import { parseFile } from 'music-metadata';
import { TagLib } from 'taglib-wasm';
import { textFixture } from './helpers/text-tags.ts';
import { suggestCleanup } from '../src/cleanup-session.ts';
import { wavBytes } from './helpers/cleanup-files.ts';
import { createLogger } from '../src/logging.ts';
import { createLyrics } from '../src/lyrics.ts';
import { scanFileFactsReusable } from '../src/scan.ts';
import { createDecisions } from '../src/decisions.ts';
import { createUnify } from '../src/unify.ts';

Deno.test('cleanup: scans suggest once without changing files or listener facts; reject survives rescan', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const path = `${root}/01 - Artist - Song.mp3`;
  await tagged(path, { TIT2: 'Artist - A TITLE (Live)', TPE1: 'Artist' });
  const original = await Deno.readFile(path);
  const store = await openStore(`${dir}/data`);
  try {
    await createLibraries(store).add('Fixture', root);
    const notify = createNotify();
    const events: string[][] = [];
    notify.subscribe((types) => events.push(types));
    await scanLibrary(store, undefined, undefined, undefined, { notify });
    const files = await store.catalog.scanFilesSnapshot();
    assertEquals(files.length, 1);
    const song = files[0];
    assertEquals(song.title, 'Artist - A TITLE (Live)');
    const proposals = await store.candidates.candidatesFor('song', song.id);
    assertEquals(proposals.length, 1);
    const proposal = proposals[0];
    assertEquals(proposal.kind, 'fields');
    assertEquals(proposal.confidence, 'medium');
    assertEquals(proposal.details.ruleVersion, 1);
    assert(events.some((types) => types.includes('proposals')));
    assertEquals(proposal.details.fields, {
      title: {
        before: ['Artist - A TITLE (Live)'],
        after: ['A TITLE (Live)'],
        reason: 'title_cleanup',
      },
      trackNumber: { before: null, after: ['1'], reason: 'filename' },
    });
    assertEquals(
      await store.candidates.strongestOpen('song', song.id, 'fields'),
      null,
    );
    await scanLibrary(store, undefined, undefined, undefined, {
      mode: 'quick',
    });
    assertEquals(
      (await store.candidates.candidatesFor('song', song.id)).length,
      1,
    );
    await store.candidates.reject(proposal.id);
    await scanLibrary(store);
    assertEquals(
      (await store.candidates.candidatesFor('song', song.id)).map((
        p,
      ) => [p.id, p.state]),
      [[proposal.id, 'rejected']],
    );
    assertEquals(await Deno.readFile(path), original);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup: identity covers exact field, before and after, not reason or key ordering', async () => {
  const title = {
    before: [' RAW '],
    after: ['RAW'],
    reason: 'transport_characters' as const,
  };
  const album = { before: null, after: ['Album'], reason: 'filename' as const };
  const hash = await fieldFixHash({ title, album });
  assertEquals(
    await fieldFixHash({ album, title: { ...title, reason: 'title_cleanup' } }),
    hash,
  );
  assert(
    await fieldFixHash({ title: { ...title, before: ['RAW '] }, album }) !==
      hash,
  );
  assert(
    await fieldFixHash({ title: { ...title, after: ['Raw'] }, album }) !== hash,
  );
  assert(await fieldFixHash({ artists: title, album }) !== hash);
});

Deno.test('cleanup: a read-only library still receives proposals and no hidden files', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-readonly-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const path = `${root}/_.mp3`;
  await tagged(path, { TIT2: 'Artist - A TITLE (Live)', TPE1: 'Artist' });
  const store = await openStore(`${dir}/data`);
  try {
    await createLibraries(store).add('Fixture', root);
    await Deno.chmod(path, 0o444);
    await Deno.chmod(root, 0o555);
    await scanLibrary(store);
    const [song] = await store.catalog.scanFilesSnapshot();
    const [proposal] = await store.candidates.candidatesFor('song', song.id);
    assertEquals(proposal.state, 'open');
    assertEquals([...Deno.readDirSync(root)].map((e) => e.name), ['_.mp3']);
  } finally {
    await Deno.chmod(root, 0o755);
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup: raw property snapshots keep multiple values and empty tags distinct from absence', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-raw-' });
  const path = `${dir}/_.mp3`;
  try {
    await tagged(path, [
      ['TIT2', ''],
      ['TPE1', 'Artist\u0000Guest'],
      ['TRCK', '4/12'],
    ]);
    assertEquals(await readTextTags(path), {
      title: [''],
      artists: ['Artist', 'Guest'],
      album: null,
      albumArtists: null,
      genre: null,
      trackNumber: ['4/12'],
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const format of ['mp3', 'flac', 'm4a', 'ogg', 'opus']) {
  Deno.test(`cleanup ${format}: only exactly restorable empty fields get suggestions`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'cleanup-empty-' });
    const path = `${dir}/Artist - Song.${format}`;
    const store = await openStore(`${dir}/db`);
    try {
      if (format === 'mp3') await tagged(path, { TIT2: '', TALB: ' Album ' });
      else await textFixture(path, format);
      if (format === 'm4a') {
        const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
        using file = await lib.open(path);
        file.setProperties({ ...file.properties(), title: [''] });
        await file.saveToFile(path);
      }
      const library = await createLibraries(store).add('Fixture', dir);
      const tags = await readTextTags(path);
      // Direct exact acquisition is injected for formats whose public setter
      // cannot create an empty tag. The writer's capability has a real
      // dependency readback test per format, independently of this filter.
      await createCleanup(store, createState(store), {
        readTextTags() {
          return Promise.resolve({
            ...tags,
            title: [''],
            artists: [' A ', '', 'B'],
          });
        },
      }).reconcile({
        id: 'fixture',
        libraryId: library.id,
        path,
        rel: 'fixture',
      });
      const [proposal] = await store.candidates.candidatesFor(
        'song',
        'fixture',
      );
      const fields = proposal.details.fields as Record<string, unknown>;
      assertEquals(
        suggestCleanup({
          songs: [{
            ref: 'fixture',
            fileName: `Artist - Song.${format}`,
            tags: { ...tags, title: [''], artists: [' A ', '', 'B'] },
          }],
        }),
        {
          suggestions: [{ ref: 'fixture', fields }],
          ruleVersion: proposal.details.ruleVersion,
        },
      );
      assertEquals('title' in fields, format === 'm4a');
      assertEquals('artists' in fields, format === 'm4a');
      assert('album' in fields);
      assertEquals(proposal.details.fileHash, undefined);
    } finally {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('cleanup: reuse scan observations, acquire exact values only for a prospective suggestion', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-observed-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const path = `${root}/_.mp3`;
  await tagged(path, { TIT2: 'Mr. Brightside', TPE1: 'Artist', TRCK: '4/12' });
  const store = await openStore(`${dir}/data`);
  try {
    const library = await createLibraries(store).add('Fixture', root);
    const song = { id: 'observed', path, libraryId: library.id, rel: '_.mp3' };
    const meta = await parseFile(path);
    const observed = textTagsFromMetadata(meta);
    assertEquals(observed, {
      title: ['Mr. Brightside'],
      artists: ['Artist'],
      album: null,
      albumArtists: null,
      genre: null,
      trackNumber: ['4/12'],
    });
    let reads = 0;
    const cleanup = createCleanup(store, createState(store), {
      async readTextTags(path) {
        reads++;
        return await readTextTags(path);
      },
    });
    await cleanup.reconcile(song, observed);
    assertEquals(reads, 0);
    await tagged(path, {
      TIT2: ' Artist - Song ',
      TPE1: 'Artist',
      TRCK: '4/12',
    });
    await cleanup.reconcile(song, textTagsFromMetadata(await parseFile(path)));
    assertEquals(reads, 1);
    const [proposal] = await store.candidates.candidatesFor('song', song.id);
    assertEquals((proposal.details.fields as Record<string, unknown>).title, {
      before: [' Artist - Song '],
      after: ['Song'],
      reason: 'title_cleanup',
    });
    // An approximate preview can invite an exact read, never authorize a write
    // or a proposal with approximate "before" values.
    await tagged(path, {
      TIT2: 'Already curated',
      TPE1: 'Artist',
      TRCK: '4/12',
    });
    await cleanup.reconcile(song, { ...observed, title: ['Artist - Song'] });
    assertEquals(reads, 2);
    assertEquals(await store.candidates.candidatesFor('song', song.id), []);
    await createState(store).set('cleanup.suggestTagFixes', 'false');
    await cleanup.reconcile(song, { ...observed, title: ['Artist - Song'] });
    assertEquals(reads, 2);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup suggestions: exact library parity for encoding, transport and title evidence', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-parity-' });
  const store = await openStore(`${dir}/db`);
  try {
    const library = await createLibraries(store).add('Fixture', dir);
    const cleanup = createCleanup(store, createState(store));
    for (
      const [index, title] of [
        'Fran\u00c3\u00a7ais',
        '\u200B A song \uE000 ',
        'Artist - A SHOUTING TITLE (Official Video)',
        '',
      ].entries()
    ) {
      const fileName = `0${index + 1} - Artist - Song.mp3`;
      const path = `${dir}/${fileName}`;
      await tagged(path, { TIT2: title, TPE1: 'Artist', TALB: ' Album ' });
      const tags = await readTextTags(path);
      await cleanup.reconcile({
        id: String(index),
        libraryId: library.id,
        path,
        rel: fileName,
      });
      const [proposal] = await store.candidates.candidatesFor(
        'song',
        String(index),
      );
      assertEquals(
        suggestCleanup({ songs: [{ ref: String(index), fileName, tags }] }),
        {
          suggestions: [{
            ref: String(index),
            fields: proposal.details.fields,
          }],
          ruleVersion: proposal.details.ruleVersion,
        },
      );
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup: a library WAV gets no proposal, the same tags in an MP3 do', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-wav-' });
  const store = await openStore(`${dir}/db`);
  try {
    const library = await createLibraries(store).add('Fixture', dir);
    const cleanup = createCleanup(store, createState(store));
    await tagged(`${dir}/song.mp3`, { TIT2: ' Song ', TPE1: 'Artist' });
    await Deno.writeFile(`${dir}/song.wav`, wavBytes());
    {
      const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
      using file = await lib.open(`${dir}/song.wav`);
      file.setProperties({ title: [' Song '], artist: ['Artist'] });
      await file.saveToFile(`${dir}/song.wav`);
    }
    for (
      const [name, proposals] of [['song.mp3', 1], ['song.wav', 0]] as const
    ) {
      const path = `${dir}/${name}`;
      assertEquals((await readTextTags(path)).title, [' Song ']);
      await cleanup.reconcile({
        id: name,
        libraryId: library.id,
        path,
        rel: name,
      });
      assertEquals(
        (await store.candidates.candidatesFor('song', name)).length,
        proposals,
        name,
      );
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup: a signature change during exact acquisition cannot create a torn proposal', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-acquisition-race-' });
  const path = `${dir}/song.mp3`;
  const store = await openStore(`${dir}/db`);
  try {
    await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    const library = await createLibraries(store).add('Fixture', dir);
    await createCleanup(store, createState(store), {
      async readTextTags(path) {
        const before = await readTextTags(path);
        await tagged(path, {
          TIT2: 'A different external title',
          TPE1: 'Artist',
        });
        return before;
      },
    }).reconcile({
      id: 'fixture',
      libraryId: library.id,
      path,
      rel: 'song.mp3',
    });
    assertEquals(await store.candidates.candidatesFor('song', 'fixture'), []);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup: stale suggestions withdraw, unchanged quick scans keep them, setting disables generation', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-withdraw-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const path = `${root}/_.mp3`;
  await tagged(path, { TIT2: 'Artist - A TITLE (Live)', TPE1: 'Artist' });
  const store = await openStore(`${dir}/data`);
  try {
    await createLibraries(store).add('Fixture', root);
    await scanLibrary(store);
    const [song] = await store.catalog.scanFilesSnapshot();
    const [first] = await store.candidates.candidatesFor('song', song.id);
    assert(first);
    await scanLibrary(store, undefined, undefined, undefined, {
      mode: 'quick',
    });
    assertEquals(
      (await store.candidates.candidatesFor('song', song.id))[0].id,
      first.id,
    );
    await tagged(path, { TIT2: 'Already curated', TPE1: 'Artist' });
    await scanLibrary(store);
    assertEquals(await store.candidates.candidatesFor('song', song.id), []);
    await createState(store).set('cleanup.suggestTagFixes', 'false');
    await tagged(path, {
      TIT2: 'Artist - ANOTHER TITLE (Live)',
      TPE1: 'Artist',
    });
    await scanLibrary(store);
    assertEquals(await store.candidates.candidatesFor('song', song.id), []);
    await createState(store).set('cleanup.suggestTagFixes', 'true');
    await scanLibrary(store);
    const [next] = await store.candidates.candidatesFor('song', song.id);
    assert(next);
    assertEquals(next.state, 'open');
    assertEquals(
      (next.details.fields as Record<string, { before: unknown }>).title.before,
      ['Artist - ANOTHER TITLE (Live)'],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

for (const failure of ['missing', 'unreadable', 'parser'] as const) {
  Deno.test(`cleanup scan: ${failure} acquisition keeps old suggestion and continues later reconciliation`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'cleanup-failure-' });
    const root = `${dir}/music`;
    await Deno.mkdir(root);
    const store = await openStore(`${dir}/db`);
    const log = createLogger({ sinks: { stdout() {}, stderr() {} } });
    const bad = `${root}/bad.mp3`;
    try {
      await tagged(bad, { TIT2: 'Artist - Bad', TPE1: 'Artist' });
      await tagged(`${root}/later.mp3`, {
        TIT2: 'Artist - Later',
        TPE1: 'Artist',
      });
      await createLibraries(store).add('Fixture', root);
      await scanLibrary(store);
      const songs = await store.catalog.scanFilesSnapshot();
      const badSong = songs.find((song) => song.path === bad)!;
      const [old] = await store.candidates.candidatesFor('song', badSong.id);
      const replace = store.catalog.replaceCatalog;
      store.catalog.replaceCatalog = async (input) => {
        const result = await replace(input);
        if (failure === 'missing') await Deno.remove(bad);
        if (failure === 'unreadable') await Deno.chmod(bad, 0);
        if (failure === 'parser') await Deno.writeTextFile(bad, 'not media');
        return result;
      };
      const reconciled: string[] = [];
      const lyrics = createLyrics(store);
      const local = store.candidates.reconcileLocal;
      store.candidates.reconcileLocal = (...args) => {
        if (args[1] === 'artist') reconciled.push('artist');
        return local(...args);
      };
      const result = await scanLibrary(store, undefined, log, {
        ...lyrics,
        localVersions(...args) {
          reconciled.push(args[0]);
          return lyrics.localVersions(...args);
        },
      });
      assertEquals(result.files, 2);
      assertEquals(await store.candidates.byId(old.id), old);
      assertEquals(reconciled.length, 3);
      assertEquals(reconciled.at(-1), 'artist');
      const errors = log.records({ limit: 100 }).records.filter((r) =>
        r.event === 'scan_cleanup_failed'
      );
      assertEquals(errors.length, 1);
      assertEquals(errors[0].fields.path, bad);
      assertEquals(
        errors[0].fields.kind,
        failure === 'parser' ? 'parse' : 'read',
      );
    } finally {
      await Deno.chmod(bad, 0o600).catch(() => {});
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('cleanup scan: database errors and cancellation still fail the scan', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-fatal-' });
  const store = await openStore(`${dir}/db`);
  const root = `${dir}/music`;
  try {
    await Deno.mkdir(root);
    await tagged(`${root}/song.mp3`, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await createLibraries(store).add('Fixture', root);
    store.candidates.reconcileFields = () =>
      Promise.reject(new Error('database failed'));
    await assertRejects(() => scanLibrary(store), Error, 'database failed');
    const controller = new AbortController();
    const replace = store.catalog.replaceCatalog;
    store.catalog.replaceCatalog = async (input) => {
      const result = await replace(input);
      controller.abort(new Error('cancelled'));
      return result;
    };
    await assertRejects(
      () =>
        scanLibrary(store, undefined, undefined, undefined, {
          signal: controller.signal,
        }),
      Error,
      'cancelled',
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup quick scan: reread files refresh suggestions even with absent stat facts or scan cache', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-null-stat-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const path = `${root}/song.mp3`;
  const store = await openStore(`${dir}/db`);
  const stat = Deno.stat;
  try {
    await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await createLibraries(store).add('Fixture', root);
    Deno.stat = async (...args) => {
      const info = await stat(...args);
      return String(args[0]) === path ? { ...info, ino: null } : info;
    };
    await scanLibrary(store, undefined, undefined, undefined, {
      mode: 'quick',
    });
    const [song] = await store.catalog.scanFilesSnapshot();
    assertEquals(scanFileFactsReusable('quick', song.stat, song), false);
    const complete = { ...song.stat, ino: 123 };
    const cached = { ...song, stat: complete };
    assertEquals(scanFileFactsReusable('quick', complete, cached), true);
    assertEquals(scanFileFactsReusable('full', complete, cached), false);
    assertEquals(
      scanFileFactsReusable('quick', complete, {
        ...cached,
        scanFacts: undefined,
      }),
      false,
    );
    assertEquals(scanFileFactsReusable('quick', complete, undefined), false);
    assertEquals(
      (await store.candidates.candidatesFor('song', song.id)).length,
      1,
    );
    await tagged(path, { TIT2: 'Curated', TPE1: 'Artist' });
    await scanLibrary(store, undefined, undefined, undefined, {
      mode: 'quick',
    });
    assertEquals(await store.candidates.candidatesFor('song', song.id), []);
  } finally {
    Deno.stat = stat;
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup acquisition: parser errors are classified, aborts are not optional failures', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-acquire-' });
  const path = `${dir}/song.mp3`;
  try {
    await tagged(path, { TIT2: 'Song' });
    assertEquals((await acquireCleanupTags(path)).stable, true);
    const failure = await assertRejects(
      () =>
        acquireCleanupTags(
          path,
          () => Promise.reject(new Error('parser failed')),
        ),
      CleanupAcquisitionError,
    );
    assertEquals(failure.kind, 'parse');
    await assertRejects(
      () =>
        acquireCleanupTags(
          path,
          () => Promise.reject(new DOMException('cancelled', 'AbortError')),
        ),
      DOMException,
      'cancelled',
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup real M4A scan: empty tags and empty array members alone get no suggestions', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-curated-empty-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const path = `${root}/_.m4a`;
  const store = await openStore(`${dir}/db`);
  try {
    await textFixture(path, 'm4a');
    const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
    using file = await lib.open(path);
    file.setProperties({
      ...file.properties(),
      title: ['Curated'],
      artist: ['A', ''],
      albumArtist: ['Album Artist'],
      album: [''],
      genre: [''],
    });
    await file.saveToFile(path);
    const before = await readTextTags(path);
    assertEquals(before.artists, ['A', '']);
    assertEquals(before.album, ['']);
    assertEquals(before.genre, ['']);
    await createLibraries(store).add('Fixture', root);
    await scanLibrary(store);
    const [song] = await store.catalog.scanFilesSnapshot();
    assertEquals(await store.candidates.candidatesFor('song', song.id), []);
    assertEquals(await readTextTags(path), before);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

for (const format of ['mp3', 'flac', 'm4a', 'ogg', 'opus']) {
  Deno.test(`cleanup ${format}: invisible-only values become absent, never empty replacements`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'cleanup-after-empty-' });
    const path = `${dir}/_.${format}`;
    const store = await openStore(`${dir}/db`);
    try {
      await textFixture(path, format);
      const library = await createLibraries(store).add('Fixture', dir);
      const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
      using file = await lib.open(path);
      file.setProperties({
        ...file.properties(),
        album: ['\u200B'],
        genre: ['Rock', '\u200B'],
      });
      await file.saveToFile(path);
      await createCleanup(store).reconcile({
        id: 'fixture',
        path,
        libraryId: library.id,
        rel: 'fixture',
      });
      const [proposal] = await store.candidates.candidatesFor(
        'song',
        'fixture',
      );
      const fields = proposal.details.fields as FieldFixes;
      assertEquals(fields.album!.after, null);
      assertEquals(fields.genre!.after, ['Rock']);
      const selected: TextField[] = ['album', 'genre'];
      const original = await snapshotTextTags(path, selected);
      await writeTags(path, {
        text: { album: null, genre: ['Rock'] },
        expectedText: original.values,
      });
      assertEquals((await readTextTags(path)).album, null);
      assertEquals((await readTextTags(path)).genre, ['Rock']);
      await writeTags(path, {
        text: original.values,
        restoreText: original,
        expectedText: { album: null, genre: ['Rock'] },
      });
      const restored = await readTextTags(path);
      assertEquals(restored.album, original.values.album);
      assertEquals(restored.genre, original.values.genre);
    } finally {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

async function suggestions(prefix: string) {
  const dir = await Deno.makeTempDir({ prefix });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const store = await openStore(`${dir}/db`);
  await createLibraries(store).add('Fixture', root);
  return {
    dir,
    root,
    store,
    async open() {
      return (await store.candidates.page({
        offset: 0,
        limit: 50,
        kind: 'fields',
        state: 'open',
      })).rows;
    },
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('cleanup: declined edits are exact, and an applied or open one is not declined', () => {
  const fix = (before: string, after: string) => ({
    before: [before],
    after: [after],
    reason: 'title_cleanup' as const,
  });
  const fields = { title: fix('A - B', 'B'), genre: fix('C', 'D') };
  const proposal = (
    state: 'open' | 'accepted' | 'rejected',
    selectedFields?: string[],
    source = 'cleanup',
  ) => ({
    kind: 'fields' as const,
    source,
    state,
    details: { fields, selectedFields },
  });
  const title = '["title",["A - B"],["B"]]';
  const genre = '["genre",["C"],["D"]]';
  for (
    const [input, expected] of [
      [proposal('open'), []],
      [proposal('open', ['title']), []],
      [proposal('accepted', ['title', 'genre']), []],
      [proposal('accepted', ['title']), [genre]],
      [proposal('rejected'), [title, genre]],
      [proposal('rejected', ['title']), [title, genre]],
      [proposal('rejected', undefined, 'other'), []],
    ] as const
  ) assertEquals([...declinedFieldEdits([input])], [...expected]);
});

Deno.test('cleanup: an edit the user turned down stays away when its other fields change', async () => {
  const f = await suggestions('cleanup-declined-');
  try {
    const path = `${f.root}/_.mp3`;
    const tags = { TPE1: 'Artist', TALB: 'Al\u200Bbum', TIT2: 'Artist - Song' };
    await tagged(path, tags);
    await scanLibrary(f.store);
    const [first] = await f.open();
    assertEquals(Object.keys(first.details.fields as object), [
      'title',
      'album',
    ]);
    // Apply the title only: the album was left as it is, on purpose.
    await createDecisions(f.store).accept(first.id, { fields: ['title'] });
    const job = (await f.store.lookups.claimNext('core.unify'))!;
    await createUnify(f.store)(job, new AbortController().signal);
    await f.store.lookups.finish(job.id, { state: 'done' });
    await scanLibrary(f.store);
    assertEquals(await f.open(), []);
    // A dismissed pair, then one of them is corrected elsewhere.
    const other = `${f.root}/other.mp3`;
    await tagged(other, tags);
    await scanLibrary(f.store);
    const [second] = await f.open();
    await f.store.candidates.reject(second.id);
    await tagged(other, { ...tags, TIT2: 'Song' });
    await scanLibrary(f.store);
    assertEquals(await f.open(), []);
    // A different edit of the same field is a new question.
    await tagged(other, { ...tags, TIT2: 'Song', TALB: 'An\u200Bother' });
    await scanLibrary(f.store);
    assertEquals((await f.open()).length, 1);
  } finally {
    await f.close();
  }
});

Deno.test('cleanup: suggestions of a removed song go away, decided ones and a returning file do not', async () => {
  const f = await suggestions('cleanup-removed-');
  try {
    const path = `${f.root}/_.mp3`;
    const kept = `${f.root}/kept.mp3`;
    await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await tagged(kept, { TIT2: 'Other - Song', TPE1: 'Other' });
    await scanLibrary(f.store);
    assertEquals((await f.open()).length, 2);
    const away = `${f.dir}/away.mp3`;
    await Deno.rename(path, away);
    await scanLibrary(f.store, undefined, undefined, undefined, {
      mode: 'quick',
    });
    const [left] = await f.open();
    assertEquals((await f.open()).length, 1);
    assertEquals(
      (left.details.fields as Record<string, { after: unknown }>).title.after,
      ['Song'],
    );
    await f.store.candidates.reject(left.id);
    await Deno.remove(kept);
    await Deno.rename(away, path);
    await scanLibrary(f.store, undefined, undefined, undefined, {
      mode: 'quick',
    });
    assertEquals((await f.open()).length, 1);
    assertEquals((await f.store.candidates.byId(left.id))?.state, 'rejected');
  } finally {
    await f.close();
  }
});

Deno.test('cleanup: a fix can be applied and undone after its song moved to another library', async () => {
  const f = await suggestions('cleanup-library-');
  try {
    const second = `${f.dir}/second`;
    await Deno.mkdir(second);
    await createLibraries(f.store).add('Second', second);
    await tagged(`${f.root}/_.mp3`, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await scanLibrary(f.store);
    const [fix] = await f.open();
    const decisions = createDecisions(f.store);
    const run = async () => {
      const job = (await f.store.lookups.claimNext('core.unify'))!;
      await createUnify(f.store)(job, new AbortController().signal);
      await f.store.lookups.finish(job.id, { state: 'done' });
    };
    await Deno.rename(`${f.root}/_.mp3`, `${second}/_.mp3`);
    await scanLibrary(f.store);
    assertEquals(
      (await f.store.catalog.getSong(fix.entityId))?.path,
      `${second}/_.mp3`,
    );
    await decisions.accept(fix.id);
    await run();
    assertEquals((await readTextTags(`${second}/_.mp3`)).title, ['Song']);
    await Deno.rename(`${second}/_.mp3`, `${f.root}/_.mp3`);
    await scanLibrary(f.store);
    await decisions.revert(fix.id);
    await run();
    assertEquals((await readTextTags(`${f.root}/_.mp3`)).title, [
      'Artist - Song',
    ]);
  } finally {
    await f.close();
  }
});
