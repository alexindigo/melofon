import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from '@std/assert';
import type { LocalVersion } from '../src/store/candidates.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import {
  lyricsCollectionHash,
  type LyricsEntry,
  selectLyricsEntries,
} from '../src/lyrics.ts';
import {
  type Candidate,
  type CandidateInput,
  PublicationPendingError,
} from '../src/store/candidates.ts';

async function selectionInput(
  original: Candidate,
  entries: LyricsEntry[],
): Promise<CandidateInput> {
  return {
    ...original,
    source: `selection:${original.id}`,
    imageHash: await lyricsCollectionHash(entries),
    details: {
      selectedFrom: original.id,
      lyrics: { origin: original.origin, entries },
    },
  };
}

Deno.test('R14 selections and jobs are atomic immutable snapshots; stale authority cannot publish', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'lyrics-selection-' });
  let store = await openStore(dir);
  try {
    const entries: LyricsEntry[] = [
      { language: 'eng', synced: false, lines: [{ text: 'Same' }] },
      { language: 'eng', synced: true, lines: [{ text: 'Same', start: 1000 }] },
      { language: 'fra', synced: false, lines: [{ text: 'Same' }] },
    ];
    const [original] = await store.candidates.addCandidates([{
      entityType: 'song',
      entityId: 'song',
      kind: 'lyrics',
      source: 'provider',
      confidence: 'strong',
      imageHash: await lyricsCollectionHash(entries),
      imageExt: 'lyrics',
      libraryId: 'library',
      origin: 'https://provider.invalid/song',
      details: { lyrics: { entries } },
    }]);
    const firstInput = await selectionInput(original, entries.slice(0, 2));
    const first = await store.candidates.acceptLyricsSelection(
      original,
      firstInput,
    );
    const firstId = first.id;
    assertEquals(await store.candidates.proposal(firstId), first);
    await rawSql(store).run(
      `UPDATE lookup_jobs SET state='active' WHERE facts_hash='${firstId}'`,
    );
    const { id: secondId } = await store.candidates.acceptLyricsSelection(
      original,
      await selectionInput(original, [entries[1], entries[2]]),
    );
    assertNotEquals(firstId, secondId);
    assertEquals(
      (await store.candidates.proposal(firstId))?.publication.state,
      'pending',
    );
    assertEquals(await store.candidates.byId(original.id), original);
    await assertRejects(
      () => store.candidates.acceptLyricsSelection(original, firstInput),
      PublicationPendingError,
    );
    const jobs = await rawSql(store).all<{ facts_hash: string }>(
      "SELECT facts_hash FROM lookup_jobs WHERE plugin='core.unify' ORDER BY seq",
    );
    assertEquals(jobs.map((job) => job.facts_hash), [firstId, secondId]);
    await store.candidates.setState(original.id, 'rejected');
    await assertRejects(() => store.candidates.acceptLyricsSelection(original));
    assertEquals(
      (await store.candidates.candidatesFor('song', 'song')).length,
      3,
    );
    await store.candidates.setState(firstId, 'rejected');
    await assertRejects(() =>
      store.candidates.assertLyricsSelectionCurrent(first)
    );
    await assertRejects(() => store.candidates.finishLyricsSelection(first));
    assertEquals((await store.candidates.byId(firstId))?.state, 'rejected');
    const second = await store.candidates.byId(secondId);
    assert(second);
    await store.candidates.assertLyricsSelectionCurrent(second);
    await store.candidates.finishLyricsSelection(second);
    assertEquals((await store.candidates.byId(secondId))?.state, 'accepted');
    await store.close();
    store = await openStore(dir);
    assertEquals(
      (await store.candidates.byId(firstId))?.details,
      first.details,
    );
    assertEquals(
      (await store.candidates.byId(secondId))?.details,
      second.details,
    );
    // Whole selection uses the original payload and old store entrypoint remains.
    const current = await store.candidates.byId(original.id);
    assert(current);
    assertEquals(
      (await store.candidates.acceptLyricsSelection(current)).id,
      original.id,
    );
    await assertRejects(
      () => store.candidates.accept(original.id),
      PublicationPendingError,
    );
    assertEquals(
      (await store.candidates.byId(original.id))?.details,
      original.details,
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('R14 duplicate proposals retain their hash and reuse one immutable selection across reopen', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'lyrics-duplicate-selection-' });
  let store = await openStore(dir);
  try {
    const entry: LyricsEntry = {
      language: 'eng',
      synced: false,
      lines: [{ text: 'Same' }],
    };
    const entries = [entry, structuredClone(entry)];
    const [original] = await store.candidates.addCandidates([{
      entityType: 'song',
      entityId: 'song',
      kind: 'lyrics',
      source: 'provider',
      confidence: 'strong',
      imageHash: await lyricsCollectionHash(entries),
      imageExt: 'lyrics',
      libraryId: 'library',
      origin: 'https://provider.invalid/song',
      details: { lyrics: { entries } },
    }]);
    const input = await selectionInput(original, selectLyricsEntries(entries));
    const selected = await store.candidates.acceptLyricsSelection(
      original,
      input,
    );
    const id = selected.id;
    assertNotEquals(id, original.id);
    assertNotEquals(input.imageHash, original.imageHash);
    await assertRejects(
      async () =>
        await store.candidates.acceptLyricsSelection(
          original,
          await selectionInput(original, selectLyricsEntries(entries, [1, 0])),
        ),
      PublicationPendingError,
    );
    assertEquals(await store.candidates.byId(original.id), original);
    assertEquals(await store.candidates.proposal(id), selected);
    assertEquals(selected.details, {
      selectedFrom: original.id,
      lyrics: { origin: original.origin, entries: [entry] },
    });
    await store.close();
    store = await openStore(dir);
    assertEquals(await store.candidates.byId(original.id), original);
    assertEquals(await store.candidates.proposal(id), selected);
    await assertRejects(
      async () =>
        await store.candidates.acceptLyricsSelection(
          original,
          await selectionInput(original, selectLyricsEntries(entries, [1])),
        ),
      PublicationPendingError,
    );
    assertEquals(
      await rawSql(store).all(
        "SELECT facts_hash FROM lookup_jobs WHERE plugin='core.unify'",
      ),
      [{ facts_hash: id }],
    );
    await store.candidates.finishLyricsSelection(selected);
    assertEquals((await store.candidates.byId(id))?.state, 'accepted');
    assertEquals(await store.candidates.byId(original.id), original);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

for (
  const [release, kinds] of [
    ['before lyrics', "'cover', 'fields'"],
    ['before file names', "'cover', 'fields', 'lyrics'"],
  ]
) {
  Deno.test(`H6 old candidates CHECK migration keeps every decision, queue row and ordering sequence across reopen (${release})`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'lyrics-migration-' });
    let store = await openStore(dir);
    try {
      const schema = await Deno.readTextFile('src/store/schema.sql');
      const definition = schema.split(';').find((sql) =>
        /CREATE TABLE IF NOT EXISTS candidates\s*\(/.test(sql)
      )!;
      // Disposable old-version schema, seeded only through the testing/store APIs.
      await rawSql(store).run('DROP TABLE candidates');
      await rawSql(store).run(
        definition.replace("'cover', 'fields', 'lyrics', 'path'", kinds),
      );
      // A later migration had added this one to the released table.
      await rawSql(store).run(
        'ALTER TABLE candidates ADD COLUMN publication_job_id VARCHAR',
      );
      for (const state of ['open', 'accepted', 'rejected', 'edited'] as const) {
        const [candidate] = await store.candidates.addCandidates([{
          entityType: 'album',
          entityId: state,
          kind: 'cover',
          source: 'local',
          confidence: null,
          imageHash: state,
          imageExt: 'png',
          libraryId: 'kept',
          origin: `origin-${state}`,
          details: { arbitrary: { kept: state }, preserved: true },
        }]);
        await store.candidates.setState(candidate.id, state);
      }
      await store.lookups.enqueue([{
        plugin: 'core.unify',
        entityType: 'album',
        entityId: 'accepted',
        factsHash: 'kept-choice',
        mode: 'all',
      }]);
      await rawSql(store).run(
        `UPDATE candidates SET publication_job_id = 'job' WHERE entity_id = 'accepted'`,
      );
      const before = await rawSql(store).all(
        'SELECT * FROM candidates ORDER BY seq',
      );
      const jobs = await rawSql(store).all(
        'SELECT * FROM lookup_jobs ORDER BY seq',
      );
      await store.close();
      store = await openStore(dir);
      assertEquals(
        await rawSql(store).all('SELECT * FROM candidates ORDER BY seq'),
        before,
      );
      assertEquals(
        await rawSql(store).all('SELECT * FROM lookup_jobs ORDER BY seq'),
        jobs,
      );
      const [lyrics] = await store.candidates.addCandidates([{
        entityType: 'song',
        entityId: 'new-song',
        kind: 'lyrics',
        source: 'local',
        confidence: null,
        imageHash: 'new-hash',
        imageExt: 'lyrics',
        libraryId: 'kept',
        origin: 'new-song',
        details: {
          lyrics: {
            entry: {
              language: 'xxx',
              synced: false,
              lines: [{ text: 'Kept words' }],
            },
          },
        },
      }]);
      assert(lyrics);
      const [names] = await store.candidates.addCandidates([{
        entityType: 'album',
        entityId: 'new-album',
        kind: 'path',
        source: 'naming',
        confidence: 'medium',
        imageHash: 'new-names',
        imageExt: 'path',
        libraryId: 'kept',
        origin: 'In',
        details: { names: { to: 'Kept' } },
      }]);
      assertEquals(
        (await rawSql(store).all<{ seq: bigint }>(
          `SELECT seq FROM candidates WHERE id = '${lyrics.id}'`,
        ))[0].seq,
        5n,
      );
      await store.close();
      store = await openStore(dir);
      assertEquals(
        (await store.candidates.byId(lyrics.id))!.details,
        lyrics.details,
      );
      assertEquals(
        (await store.candidates.byId(names.id))!.details,
        names.details,
      );
      assertEquals(
        (await rawSql(store).all('SELECT * FROM candidates ORDER BY seq'))
          .length,
        6,
      );
    } finally {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('H6 queued lyrics selection survives a scan that resolves the live conflict and refreshes timing', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'lyrics-pending-' });
  const store = await openStore(dir);
  try {
    const details = {
      lyrics: {
        entry: {
          language: 'xxx',
          synced: true,
          lines: [{ start: 1000, text: 'Chosen words' }],
        },
      },
    };
    const version = {
      libraryId: 'library',
      imageHash: 'chosen',
      imageExt: 'lyrics',
      origin: 'kept',
      details,
    };
    const keep = (versions: LocalVersion[]) =>
      store.candidates.reconcileLocal('lyrics', 'song', [
        { id: 'kept', versions },
      ]);
    await keep([version]);
    const [candidate] = await store.candidates.candidatesFor('song', 'kept');
    await store.candidates.accept(candidate.id);
    await keep([{
      ...version,
      details: {
        lyrics: {
          entry: {
            ...details.lyrics.entry,
            lines: [{ start: 3000, text: 'Chosen words' }],
          },
        },
      },
    }]);
    assertEquals((await store.candidates.byId(candidate.id))!.details, details);
    await keep([]);
    assertEquals((await store.candidates.byId(candidate.id))!.state, 'open');
    assertEquals((await store.lookups.stats('core.unify')).waiting, 1);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
