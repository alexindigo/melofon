import { assert, assertEquals, assertRejects } from '@std/assert';
import { openStore, type Store } from '../src/store/index.ts';
import type { LookupInput } from '../src/store/lookups.ts';
import { rawSql } from '../src/store/testing.ts';
import { songQueue } from './helpers/queue.ts';

const input = (overrides: Partial<LookupInput> = {}): LookupInput => ({
  plugin: 'fixture',
  entityType: 'album',
  entityId: 'album',
  factsHash: 'facts',
  mode: 'missing',
  ...overrides,
});
async function setup(fn: (store: Store, dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-lookups-' });
  const store = await openStore(dir);
  try {
    await fn(store, dir);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test('enqueue dedupes pending and done facts, but changed facts and explicit all queue again', async () => {
  await setup(async (store) => {
    const ids = await store.lookups.enqueue([input(), input()]);
    assertEquals(ids.length, 1);
    const job = await store.lookups.claimNext('fixture');
    assert(job !== null);
    assertEquals([
      job.id,
      job.plugin,
      job.entityType,
      job.entityId,
      job.factsHash,
      job.mode,
      job.state,
      job.attempts,
      job.lastError,
      job.finishedAtMs,
    ], [
      ids[0],
      'fixture',
      'album',
      'album',
      'facts',
      'missing',
      'active',
      1,
      null,
      null,
    ]);
    assert(job.startedAtMs! >= job.queuedAtMs);
    assertEquals(await store.lookups.enqueue([input()]), []);
    await store.lookups.finish(job.id, { state: 'done' });
    assertEquals(await store.lookups.enqueue([input()]), []);
    assertEquals(
      (await store.lookups.enqueue([
        input({ factsHash: 'new' }),
        input({ mode: 'all' }),
      ])).length,
      2,
    );
    assertEquals(await store.lookups.stats('fixture'), {
      waiting: 2,
      active: 0,
      done: 1,
      failed: 0,
    });
  });
});

Deno.test('claimNext is atomic, FIFO and per-plugin under concurrent claims and playback saves', async () => {
  await setup(async (store) => {
    const ids = await store.lookups.enqueue(
      Array.from({ length: 40 }, (_, n) => input({ entityId: `${n}` })),
    );
    await store.lookups.enqueue([input({ plugin: 'other' })]);
    const claims = await Promise.all(
      Array.from({ length: 50 }, async (_, n) => {
        const job = store.lookups.claimNext('fixture');
        await store.playback.saveQueue(1, songQueue([`${n}`]));
        return await job;
      }),
    );
    assertEquals(claims.filter((j) => j !== null).map((j) => j!.id), ids);
    assertEquals(
      new Set(claims.filter((j) => j !== null).map((j) => j!.id)).size,
      40,
    );
    assertEquals(await store.playback.loadQueue(1), songQueue(['49']));
    assertEquals((await store.lookups.claimNext('other'))?.plugin, 'other');
  });
});

Deno.test('finish failure retains error; a new job can be queued on request at once, and otherwise after the failure made room', async () => {
  await setup(async (store) => {
    await store.lookups.enqueue([input()]);
    const job = (await store.lookups.claimNext('fixture'))!;
    await store.lookups.finish(job.id, {
      state: 'failed',
      error: "can't reach fixture",
    });
    assertEquals(await store.lookups.stats('fixture'), {
      waiting: 0,
      active: 0,
      done: 0,
      failed: 1,
    });
    await store.lookups.finish(job.id, { state: 'done' });
    assertEquals((await store.lookups.stats('fixture')).failed, 1);
    assertEquals(await store.lookups.enqueue([input()]), []);
    await store.lookups.retryFailures(Date.now() - 60000);
    assertEquals(await store.lookups.enqueue([input()]), []);
    const requested = input({ mode: 'all' });
    assertEquals((await store.lookups.enqueue([requested])).length, 1);
    await store.lookups.finish((await store.lookups.claimNext('fixture'))!.id, {
      state: 'failed',
      error: 'again',
    });
    await store.lookups.retryFailures(Date.now() + 1000);
    assertEquals((await store.lookups.looks('album', 10)).looks, [
      { id: input().entityId, plugins: [''], scanned: false },
    ]);
    assertEquals((await store.lookups.enqueue([input()])).length, 1);
  });
});

Deno.test('waiting finish enforces not-before and retries preserve error and attempts', async () => {
  await setup(async (store) => {
    await store.lookups.enqueue([input()]);
    const job = (await store.lookups.claimNext('fixture'))!;
    await store.lookups.finish(job.id, {
      state: 'waiting',
      notBeforeMs: Date.now() + 3600000,
      error: 'offline',
    });
    assertEquals(await store.lookups.claimNext('fixture'), null);
    // Startup only resets active jobs, never erases a persisted retry delay.
    await store.lookups.resetActive();
    assertEquals(await store.lookups.claimNext('fixture'), null);
    await store.lookups.enqueue([input({ entityId: 'ready' })]);
    assertEquals((await store.lookups.claimNext('fixture'))?.entityId, 'ready');
  });
});

Deno.test('retry claims increment attempts, retry-later does not count as a failed attempt', async () => {
  await setup(async (store) => {
    await store.lookups.enqueue([input()]);
    const first = (await store.lookups.claimNext('fixture'))!;
    await store.lookups.finish(first.id, {
      state: 'waiting',
      notBeforeMs: 0,
      error: 'offline',
    });
    const second = (await store.lookups.claimNext('fixture'))!;
    assertEquals([second.id, second.attempts, second.lastError], [
      first.id,
      2,
      'offline',
    ]);
    await store.lookups.finish(second.id, {
      state: 'waiting',
      notBeforeMs: 0,
      error: 'rate limited',
      countAttempt: false,
    });
    const third = (await store.lookups.claimNext('fixture'))!;
    assertEquals([third.id, third.attempts, third.lastError], [
      first.id,
      2,
      'rate limited',
    ]);
  });
});

Deno.test('startup resumes active jobs while kept completed work still dedupes after catalog rebuild', async () => {
  await setup(async (store, dir) => {
    await store.lookups.enqueue([input(), input({ entityId: 'done' })]);
    const active = (await store.lookups.claimNext('fixture'))!;
    const done = (await store.lookups.claimNext('fixture'))!;
    await store.lookups.finish(done.id, { state: 'done' });
    await store.catalog.replaceCatalog({
      artists: [],
      albums: [],
      albumIdentities: [],
      albumEvents: [],
      files: [],
      events: [],
      retainedIds: [],
    });
    await store.close();
    const reopened = await openStore(dir);
    try {
      const resumed = (await reopened.lookups.claimNext('fixture'))!;
      assertEquals([resumed.id, resumed.attempts], [active.id, 2]);
      assertEquals(
        await reopened.lookups.enqueue([input({ entityId: 'done' })]),
        [],
      );
    } finally {
      await reopened.close();
    }
  });
});

Deno.test('purgeFinished removes what finished before the cutoff and leaves its items to be looked at; stats are plugin-scoped', async () => {
  await setup(async (store) => {
    await store.lookups.enqueue([
      input(),
      input({ entityId: 'failed' }),
      input({ plugin: 'other' }),
    ]);
    await store.lookups.finish((await store.lookups.claimNext('fixture'))!.id, {
      state: 'done',
    });
    await store.lookups.finish((await store.lookups.claimNext('fixture'))!.id, {
      state: 'failed',
      error: 'kept',
    });
    await store.lookups.purgeFinished(0);
    assertEquals(await store.lookups.stats('fixture'), {
      waiting: 0,
      active: 0,
      done: 1,
      failed: 1,
    });
    assertEquals((await store.lookups.looks('album', 10)).looks, []);
    await store.lookups.purgeFinished(Date.now() + 1000);
    assertEquals(await store.lookups.stats('fixture'), {
      waiting: 0,
      active: 0,
      done: 0,
      failed: 0,
    });
    assertEquals(
      new Set(
        (await store.lookups.looks('album', 10)).looks.map(({ id }) => id),
      ),
      new Set([input().entityId, 'failed']),
    );
    assertEquals(await store.lookups.stats('other'), {
      waiting: 1,
      active: 0,
      done: 0,
      failed: 0,
    });
    assertEquals(await store.lookups.stats('missing'), {
      waiting: 0,
      active: 0,
      done: 0,
      failed: 0,
    });
  });
});

Deno.test('a job is not stored if its source has to look at the item again, but all others are', async () => {
  await setup(async (store) => {
    const lookAgain = (plugin: string) =>
      rawSql(store).run(`INSERT INTO lookup_looks
        (entity_type, entity_id, plugin, scanned)
        VALUES ('album', 'album', '${plugin}', false)`);
    const jobs = [
      input(),
      input({ plugin: 'other' }),
      input({ entityId: 'calm' }),
    ];
    for (
      const [again, stored] of [
        [undefined, ['fixture album', 'fixture calm', 'other album']],
        // Every source.
        ['', ['fixture calm']],
        ['fixture', ['fixture calm', 'other album']],
      ] as const
    ) {
      await rawSql(store).run('DELETE FROM lookup_jobs');
      await rawSql(store).run('DELETE FROM lookup_looks');
      await lookAgain('');
      const batch = await store.lookups.looks('album', 10);
      if (again !== undefined) await lookAgain(again);
      await store.lookups.finishLooks(batch, jobs);
      const rows = await rawSql(store).all<{ job: string }>(
        `SELECT plugin || ' ' || entity_id AS job FROM lookup_jobs ORDER BY job`,
      );
      assertEquals(rows.map(({ job }) => job), [...stored]);
      assertEquals(
        (await store.lookups.looks('album', 10)).looks.map((l) => l.plugins),
        again === undefined ? [] : [[again]],
      );
    }
  });
});

Deno.test('every library which waits is listed once, however many there are', async () => {
  await setup(async (store) => {
    const ids = Array.from({ length: 300 }, (_, n) => `library ${n}`);
    const batch = { type: 'album' as const, looks: [], upTo: 0 };
    await store.lookups.finishLooks(batch, [], ids);
    await store.lookups.finishLooks(batch, [], ids.slice(100));
    assertEquals(
      (await store.lookups.waitingLibraries()).sort(),
      ids.toSorted(),
    );
    await store.lookups.finishWaiting('library 7');
    assertEquals((await store.lookups.waitingLibraries()).length, 299);
  });
});

Deno.test('enqueue is atomic when one item violates the persistent queue contract', async () => {
  await setup(async (store) => {
    await assertRejects(() =>
      store.lookups.enqueue([
        input(),
        input({ entityId: 'bad', mode: 'invalid' as 'all' }),
      ])
    );
    assertEquals(await store.lookups.stats('fixture'), {
      waiting: 0,
      active: 0,
      done: 0,
      failed: 0,
    });
  });
});

Deno.test('added work is announced once per plugin after its commit, never for a rolled-back write', async () => {
  await setup(async (store) => {
    const announced: string[] = [];
    let waiting: Promise<number> | undefined;
    const stop = store.lookups.onEnqueued((plugin) => {
      announced.push(plugin);
      waiting = store.lookups.stats(plugin).then((stats) => stats.waiting);
    });
    await store.lookups.enqueue([
      input(),
      input({ entityId: 'second' }),
      input({ plugin: 'other' }),
    ]);
    assertEquals(announced.splice(0), ['fixture', 'other']);
    assertEquals(await waiting, 1, 'the listener sees committed work');
    await store.lookups.enqueue([input()]);
    assertEquals(announced, [], 'nothing was added');
    await assertRejects(() =>
      store.lookups.enqueue([
        input({ entityId: 'third' }),
        input({ entityId: 'bad', mode: 'invalid' as 'all' }),
      ])
    );
    assertEquals(announced, []);
    const [candidate] = await store.candidates.addCandidates([{
      entityType: 'album',
      entityId: 'album',
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: 'hash',
      imageExt: 'jpg',
      libraryId: null,
      origin: 'https://fixture.test/image',
      details: {},
    }]);
    await store.candidates.accept(candidate.id);
    assertEquals(announced.splice(0), ['core.unify']);
    stop();
    await store.lookups.enqueue([input({ entityId: 'fourth' })]);
    assertEquals(announced, []);
  });
});

Deno.test('nextDue is the earliest waiting time of that plugin only', async () => {
  await setup(async (store) => {
    assertEquals(await store.lookups.nextDue('fixture'), null);
    await store.lookups.enqueue([
      input(),
      input({ entityId: 'second' }),
      input({ plugin: 'other' }),
    ]);
    const base = Date.now();
    for (const delay of [9000, 5000]) {
      await store.lookups.finish(
        (await store.lookups.claimNext('fixture'))!.id,
        { state: 'waiting', notBeforeMs: base + delay },
      );
    }
    assertEquals(await store.lookups.nextDue('fixture'), base + 5000);
    assertEquals(await store.lookups.claimNext('fixture', base + 4999), null);
    const due = (await store.lookups.claimNext('fixture', base + 5000))!;
    assertEquals(due.entityId, 'second');
    assertEquals(await store.lookups.nextDue('fixture'), base + 9000);
    await store.lookups.finish(due.id, { state: 'done' });
    assertEquals(await store.lookups.nextDue('fixture'), base + 9000);
  });
});
