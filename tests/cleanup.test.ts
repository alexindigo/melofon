import { assert, assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createState } from '../src/state.ts';
import { openStore } from '../src/store/index.ts';
import { tagged } from './helpers/tagged.ts';
import {
  createCleanup,
  fieldFixHash,
  textTagsFromMetadata,
} from '../src/cleanup.ts';
import { createNotify } from '../src/notify.ts';
import { readTextTags } from '../src/tags.ts';
import { parseFile } from 'music-metadata';
import { TagLib } from 'taglib-wasm';
import { textFixture } from './helpers/text-tags.ts';
import { suggestCleanup } from '../src/cleanup-session.ts';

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
