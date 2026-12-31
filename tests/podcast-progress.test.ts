import {
  assert,
  assertEquals,
  assertObjectMatch,
  assertRejects,
  assertThrows,
} from '@std/assert';
import {
  capturedResumePosition,
  createPodcastProgress,
  episodeIsPlayed,
  type PodcastProgressRow,
  progressPatch,
} from '../src/podcast-progress.ts';
import { createNotify } from '../src/notify.ts';
import { authFixture } from './helpers/authentication.ts';
import { rawSql } from '../src/store/testing.ts';
import { createPlayback } from '../src/playback.ts';
import { createPlayer } from '../src/player.ts';
import type { Store } from '../src/store/index.ts';
import type { NowPlaying } from '../src/nowplaying.ts';

type ProgressStore = Store['podcastProgress'];
/** The people and the writers ask the same stand-in. */
function standIn(store: Omit<ProgressStore, 'forWriting'>): ProgressStore {
  return Object.assign(store, { forWriting: store });
}

type LogicalChanges = {
  subscribe(
    listener: (
      identity: Readonly<{ userId: string; episodeId: string }>,
    ) => void,
  ): () => void;
};

for (const delayed of [false, true]) {
  Deno.test(`progress conditional movement: skipped admission retains preceding logical row and emits nothing (delayed=${delayed})`, async () => {
    const decision = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const writes: number[] = [], changes: string[] = [], events: unknown[] = [];
    const row = { positionMs: 600000, isPlayed: true, changedAtMs: 7 };
    const notify = createNotify();
    notify.subscribe((...args) => events.push(args));
    const service = createPodcastProgress({
      podcastProgress: standIn({
        started: () => Promise.resolve([]),
        target: () => Promise.resolve({ durationMs: 3600000 }),
        getMany: () => Promise.resolve({ episode: row }),
        async set(_user, _episode, row) {
          writes.push(row.positionMs);
          entered.resolve();
          await release.promise;
          return row;
        },
      }),
    }, notify);
    service.subscribe(({ episodeId }) => changes.push(episodeId));
    let newer: Promise<unknown> | undefined;
    try {
      const facts = {
        userId: 'alice',
        episodeId: 'episode',
        positionMs: 123,
        durationMs: null,
        moved: delayed ? decision.promise : false,
      };
      service.capture(facts);
      decision.resolve(false);
      assertEquals(await service.resumePosition('alice', 'episode'), 0);
      await service.drain();
      assertEquals(writes, []);
      assertEquals(changes, []);
      assertEquals(events, []);
      assertEquals(await service.get('alice', 'episode'), row);
      newer = service.patch('alice', 'episode', { positionMs: 2400000 });
      await entered.promise;
      // A no-op after a newer pending write must preserve that logical row.
      service.capture(facts);
      assertEquals(await service.resumePosition('alice', 'episode'), 2400000);
      release.resolve();
      await newer;
      await service.drain();
      assertEquals(writes, [2400000]);
      assertEquals(changes, ['episode']);
      assertEquals(events.length, 1);
    } finally {
      decision.resolve(false);
      release.resolve();
      await newer;
      await service.close();
    }
  });
}

Deno.test('progress conditional movement: delayed accepted capture reserves order before newer PUT and notifies before storage', async () => {
  const decision = Promise.withResolvers<boolean>();
  const writes: number[] = [], events: string[] = [];
  let durable: PodcastProgressRow | null = null;
  const service = createPodcastProgress({
    podcastProgress: standIn({
      started: () => Promise.resolve([]),
      target: () => Promise.resolve({ durationMs: 3600000 }),
      getMany: (): Promise<Record<string, PodcastProgressRow>> =>
        Promise.resolve<Record<string, PodcastProgressRow>>(
          durable ? { episode: durable } : {},
        ),
      set(_user, _episode, row) {
        events.push('store');
        writes.push(row.positionMs);
        durable = row;
        return Promise.resolve(row);
      },
    }),
  }, createNotify());
  service.subscribe(() => events.push('logical'));
  let newer: Promise<unknown> | undefined;
  try {
    const facts = {
      userId: 'alice',
      episodeId: 'episode',
      positionMs: 601000,
      durationMs: null,
      moved: decision.promise,
    };
    service.capture(facts);
    assertEquals(
      events,
      [],
      'unknown movement is not announced as accepted yet',
    );
    newer = service.patch('alice', 'episode', { positionMs: 2400000 });
    decision.resolve(true);
    await newer;
    await service.drain();
    assertEquals(writes, [601000, 2400000]);
    assertEquals(events, ['logical', 'logical', 'store', 'store']);
    assertEquals(await service.resumePosition('alice', 'episode'), 2400000);
  } finally {
    decision.resolve(true);
    await newer;
    await service.close();
  }
});

Deno.test('progress logical subscription: synchronous pending admission, disposal and close fence', async () => {
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  const service = createPodcastProgress({
    podcastProgress: standIn({
      started: () => Promise.resolve([]),
      target: () => Promise.resolve({ durationMs: 3600000 }),
      getMany: () => Promise.resolve({}),
      async set(_user, _episode, row) {
        await release.promise;
        events.push('committed');
        return row;
      },
    }),
  }, createNotify());
  const port = service as typeof service & LogicalChanges;
  const pending: Promise<number>[] = [];
  let write: Promise<unknown> | undefined;
  try {
    const dispose = port.subscribe((identity) => {
      assert(Object.isFrozen(identity));
      assertEquals(identity, { userId: 'alice', episodeId: 'episode' });
      events.push('accepted');
      pending.push(service.resumePosition(identity.userId, identity.episodeId));
    });
    write = service.patch('alice', 'episode', { positionMs: 123 });
    assertEquals(events, ['accepted']);
    assertEquals(
      await pending[0],
      123,
      'pending map is installed before callback',
    );
    service.capture({
      userId: 'alice',
      episodeId: 'episode',
      positionMs: 456,
      durationMs: null,
    });
    assertEquals(events, ['accepted', 'accepted']);
    assertEquals(await pending[1], 456);
    dispose();
    dispose();
    service.capture({
      userId: 'alice',
      episodeId: 'episode',
      positionMs: 789,
      durationMs: null,
    });
    assertEquals(events.length, 2);
    port.subscribe(() => events.push('late'));
    const closed = service.close();
    assertThrows(() => port.subscribe(() => {}), Error, 'closed');
    assertThrows(() =>
      service.capture({
        userId: 'alice',
        episodeId: 'episode',
        positionMs: 0,
        durationMs: null,
      })
    );
    release.resolve();
    await write;
    await closed;
    assertEquals(events, [
      'accepted',
      'accepted',
      'committed',
      'committed',
      'committed',
    ]);
  } finally {
    release.resolve();
    await write;
    await service.close();
  }
});

Deno.test('progress logical subscription: listener failures are reported without losing writes or starving peers', async () => {
  const failures: unknown[] = [], saved: number[] = [], accepted: string[] = [];
  const service = createPodcastProgress(
    {
      podcastProgress: standIn({
        started: () => Promise.resolve([]),
        target: () => Promise.resolve({ durationMs: null }),
        getMany: () => Promise.resolve({}),
        set(_user, _episode, row) {
          saved.push(row.positionMs);
          return Promise.resolve(row);
        },
      }),
    },
    createNotify(),
    { event: (_name, facts) => failures.push(facts) },
  );
  const port = service as typeof service & LogicalChanges;
  try {
    port.subscribe(() => {
      throw new Error('broken dependency consumer');
    });
    port.subscribe(({ episodeId }) => accepted.push(episodeId));
    await service.patch('alice', 'one', { positionMs: 123 });
    assertEquals(saved, [123]);
    assertEquals(accepted, ['one']);
    assertEquals(failures.length, 1);
  } finally {
    await service.close();
  }
});

async function setup() {
  const f = await authFixture();
  const channel = await f.store.podcasts.add('https://podcast.test/feed');
  const feed = {
    title: 'Show',
    description: null,
    imageUrl: null,
    episodes: [{
      guid: 'one',
      title: 'Episode',
      description: null,
      publishDate: null,
      enclosureUrl: 'https://podcast.test/one.mp3',
      contentType: 'audio/mpeg',
      enclosureLength: null,
      duration: 1200,
    }],
  };
  await f.store.podcasts.saveFeed(channel.id, feed, 1);
  const [episode] = await f.store.podcasts.episodes(channel.id);
  const bob = await f.auth.users.create(f.admin.id, {
    username: 'bob',
    password: 'password-bob',
    role: 'user',
  });
  const notify = createNotify();
  const events: unknown[] = [];
  notify.subscribe((types, keys, audience) =>
    events.push({ types, keys, audience })
  );
  const progress = createPodcastProgress(f.store, notify);
  return { ...f, channel, feed, episode, bob, progress, events };
}

Deno.test('episodeIsPlayed: inclusive smaller threshold, unknown duration and reversal', () => {
  for (const duration of [600000, 1200000, 7200000]) {
    const boundary = duration - Math.min(60000, duration * 0.05);
    assertEquals(episodeIsPlayed(boundary - 1, duration), false);
    assertEquals(episodeIsPlayed(boundary, duration), true);
    assertEquals(episodeIsPlayed(duration + 100, duration), true);
    assertEquals(episodeIsPlayed(0, duration), false);
  }
  for (const duration of [null, 0, -1, NaN, Infinity]) {
    assertEquals(episodeIsPlayed(999999, duration), false);
    assertEquals(episodeIsPlayed(0, duration, true), true);
  }
});

Deno.test('progressPatch: exactly one safe position or boolean', () => {
  assertEquals(progressPatch({ positionMs: 0 }), { positionMs: 0 });
  assertEquals(progressPatch({ isPlayed: false }), { isPlayed: false });
  for (
    const input of [
      {},
      null,
      [],
      { positionMs: -1 },
      { positionMs: 1.5 },
      { positionMs: Number.MAX_SAFE_INTEGER + 1 },
      { isPlayed: 1 },
      { isPlayed: true, positionMs: 1 },
      { userId: 'other' },
    ]
  ) assertThrows(() => progressPatch(input));
});

Deno.test('capturedResumePosition: retained captures qualify resume at the played boundary', async () => {
  for (const durationMs of [600000, 1200000, 3600000]) {
    const boundary = durationMs - Math.min(60000, durationMs * 0.05);
    for (const positionMs of [boundary - 1, boundary, durationMs + 100]) {
      for (const position of [positionMs, Promise.resolve(positionMs)]) {
        assertEquals(
          await capturedResumePosition({ positionMs: position, durationMs }),
          positionMs < boundary ? positionMs : 0,
        );
      }
    }
  }
  for (const naturalEnd of [false, true]) {
    assertEquals(
      await capturedResumePosition({
        positionMs: Promise.resolve(700000),
        durationMs: null,
        naturalEnd,
      }),
      naturalEnd ? 0 : 700000,
    );
  }
});

Deno.test('progress core: manual flags preserve positions, rules reverse and owner-only committed events', async () => {
  const f = await setup();
  const { id } = f.episode;
  try {
    assertEquals(await f.progress.get(f.admin.id, id), null);
    const row = await f.progress.patch(f.admin.id, id, { positionMs: 1140000 });
    assertEquals(row?.isPlayed, true);
    assertEquals(await f.progress.resumePosition(f.admin.id, id), 0);
    assertEquals(
      (await f.progress.patch(f.admin.id, id, { isPlayed: false }))?.positionMs,
      1140000,
    );
    assertEquals(await f.progress.resumePosition(f.admin.id, id), 1140000);
    assertEquals(
      (await f.progress.patch(f.admin.id, id, { positionMs: 600000 }))
        ?.isPlayed,
      false,
    );
    const bob = await f.progress.patch(f.bob.id, id, { isPlayed: true });
    assertEquals(bob?.positionMs, 0);
    assertEquals((await f.progress.get(f.admin.id, id))?.positionMs, 600000);
    assertEquals(await f.progress.getMany(f.bob.id, [id]), { [id]: bob });
    assertEquals(f.events.length, 4);
    assertEquals(f.events[0], {
      types: ['podcast-progress'],
      keys: { 'podcast-progress': [id] },
      audience: { userId: f.admin.id },
    });
    assertEquals(
      await f.progress.patch('unknown', id, { positionMs: 1 }),
      null,
    );
    assertEquals(
      await f.progress.patch(f.admin.id, 'unknown', { isPlayed: true }),
      null,
    );
    assertEquals(f.events.length, 4);
  } finally {
    await f.progress.close();
    await f.close();
  }
});

Deno.test('progress store: refresh/download removal retain progress; deletion and late writes cannot resurrect it', async () => {
  const f = await setup();
  const { id } = f.episode;
  try {
    await f.progress.patch(f.bob.id, id, { positionMs: 123 });
    await f.store.podcasts.saveFeed(f.channel.id, f.feed, 2);
    await f.store.podcasts.finish(id, { status: 'deleted' });
    assertEquals((await f.progress.get(f.bob.id, id))?.positionMs, 123);
    await f.store.users.delete(f.bob.id);
    assertEquals(await f.progress.get(f.bob.id, id), null);
    assertEquals(
      await f.store.podcastProgress.set(f.bob.id, id, {
        positionMs: 1,
        isPlayed: false,
        changedAtMs: 1,
      }),
      null,
    );
    await f.progress.patch(f.admin.id, id, { positionMs: 456 });
    const cutoff = Promise.withResolvers<number>();
    f.progress.capture({
      userId: f.admin.id,
      episodeId: id,
      positionMs: cutoff.promise,
      durationMs: 1200000,
    });
    await f.store.podcasts.delete(f.channel.id);
    cutoff.resolve(777);
    await f.progress.drain();
    assertEquals(await f.progress.get(f.admin.id, id), null);
    assertEquals(
      await rawSql(f.store).all('SELECT * FROM podcast_progress'),
      [],
    );
  } finally {
    await f.progress.close();
    await f.close();
  }
});

Deno.test('progress core: captures preserve acceptance order and pending resume bypasses blocked persistence', async () => {
  const f = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writes: number[] = [];
  const real = f.store.podcastProgress.set;
  f.store.podcastProgress.set = async (...args) => {
    writes.push(args[2].positionMs);
    entered.resolve();
    await release.promise;
    return await real(...args);
  };
  const { id } = f.episode;
  const cutoff = Promise.withResolvers<number>();
  try {
    f.progress.capture({
      userId: f.admin.id,
      episodeId: id,
      positionMs: cutoff.promise,
      durationMs: 1200000,
    });
    f.progress.capture({
      userId: f.admin.id,
      episodeId: id,
      positionMs: 200,
      durationMs: 1200000,
    });
    cutoff.resolve(100);
    await entered.promise;
    assertEquals(await f.progress.resumePosition(f.admin.id, id), 200);
    assertEquals(writes, [100]);
    assertEquals(f.events, []);
    const last = f.progress.patch(f.admin.id, id, { isPlayed: true });
    assertEquals(await f.progress.resumePosition(f.admin.id, id), 0);
    release.resolve();
    assertEquals((await last)?.positionMs, 200);
    await f.progress.drain();
    assertEquals(writes, [100, 200, 200]);
    assertEquals((await f.progress.get(f.admin.id, id))?.isPlayed, true);
  } finally {
    release.resolve();
    cutoff.resolve(100);
    await f.progress.close();
    await f.close();
  }
});

Deno.test('progress core: unknown captures ignored; errors reported; close drains accepted cutoff', async () => {
  const f = await setup();
  const failures: unknown[] = [];
  const service = createPodcastProgress(f.store, createNotify(), {
    event: (_event, facts) => failures.push(facts),
  });
  const real = f.store.podcastProgress.set;
  const cutoff = Promise.withResolvers<number>();
  try {
    service.capture({
      userId: null,
      episodeId: f.episode.id,
      positionMs: 10,
      durationMs: null,
    });
    await service.drain();
    assertEquals(await service.get(f.admin.id, f.episode.id), null);
    f.store.podcastProgress.set = () => Promise.reject(new Error('storage'));
    await assertRejects(
      () => service.patch(f.admin.id, f.episode.id, { positionMs: 5 }),
      Error,
      'storage',
    );
    service.capture({
      userId: f.admin.id,
      episodeId: f.episode.id,
      positionMs: 10,
      durationMs: null,
    });
    await service.drain();
    assertEquals(failures.length, 1);
    f.store.podcastProgress.set = real;
    service.capture({
      userId: f.admin.id,
      episodeId: f.episode.id,
      positionMs: cutoff.promise,
      durationMs: null,
      naturalEnd: true,
    });
    const close = service.close();
    cutoff.resolve(88);
    await close;
    assertEquals(
      (await f.store.podcastProgress.getMany(f.admin.id, [f.episode.id]))[
        f.episode.id
      ]?.isPlayed,
      true,
    );
    await assertRejects(() =>
      service.patch(f.admin.id, f.episode.id, { positionMs: 0 })
    );
    assertThrows(() =>
      service.capture({
        userId: f.admin.id,
        episodeId: f.episode.id,
        positionMs: 99,
        durationMs: null,
      })
    );
    assert(failures.length === 1);
  } finally {
    cutoff.resolve(88);
    await service.close();
    await f.progress.close();
    await f.close();
  }
});

Deno.test('progress core: a rejected native cutoff cannot poison later accepted positions', async () => {
  const f = await setup();
  const cutoff = Promise.withResolvers<number>();
  try {
    await f.progress.patch(f.admin.id, f.episode.id, { positionMs: 11 });
    f.progress.capture({
      userId: f.admin.id,
      episodeId: f.episode.id,
      positionMs: cutoff.promise,
      durationMs: null,
    });
    const later = f.progress.patch(f.admin.id, f.episode.id, {
      positionMs: 22,
    });
    cutoff.reject(new Error('native cutoff failed'));
    assertEquals((await later)?.positionMs, 22);
    await f.progress.drain();
    assertEquals(
      (await f.progress.get(f.admin.id, f.episode.id))?.positionMs,
      22,
    );
  } finally {
    cutoff.resolve(0);
    await f.progress.close();
    await f.close();
  }
});

function playedWriteFixture(failedWrites: number) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const initial = { positionMs: 120000, isPlayed: false, changedAtMs: 7 };
  let durable = initial;
  const writes: PodcastProgressRow[] = [];
  const changes: string[] = [], events: PodcastProgressRow[] = [];
  const failures: unknown[] = [];
  const notify = createNotify();
  notify.subscribe(() => events.push(durable));
  const store = {
    started: () => Promise.resolve([]),
    target: (): Promise<{ durationMs: number } | null> =>
      Promise.resolve({ durationMs: 3600000 }),
    getMany: (): Promise<Record<string, PodcastProgressRow>> =>
      Promise.resolve({ episode: durable }),
    async set(_user: string, _episode: string, row: PodcastProgressRow) {
      const attempt = writes.push(row);
      if (attempt === 1) {
        entered.resolve();
        await release.promise;
      }
      if (attempt <= failedWrites) throw new Error(`write ${attempt} failed`);
      // Receipts must carry the actual store result, not the optimistic input.
      durable = { ...row, changedAtMs: 100 + attempt };
      return durable;
    },
  };
  const progress = createPodcastProgress(
    { podcastProgress: standIn(store) },
    notify,
    {
      event: (_name, facts) => failures.push(facts),
    },
  );
  progress.subscribe(({ episodeId }) => changes.push(episodeId));
  return {
    progress,
    store,
    initial,
    entered,
    release,
    writes,
    changes,
    events,
    failures,
    durable: () => durable,
  };
}

function observePlayedWrite(receipt: Promise<PodcastProgressRow | null>) {
  return receipt.then(
    (row) => ({ row }),
    (error: unknown) => ({ error }),
  );
}

for (const failedWrites of [0, 1, 2]) {
  for (const marks of [2, 4]) {
    Deno.test(`progress played receipt: ${marks} overlapping marks with ${failedWrites} failed writes`, async () => {
      const f = playedWriteFixture(failedWrites);
      const settled: number[] = [];
      const receipts = [
        observePlayedWrite(
          f.progress.markPlayed('alice', 'episode'),
        ).then((outcome) => {
          settled.push(0);
          return outcome;
        }),
      ];
      try {
        await f.entered.promise;
        for (let i = 1; i < marks; i++) {
          receipts.push(
            observePlayedWrite(f.progress.markPlayed('alice', 'episode')).then(
              (outcome) => {
                settled.push(i);
                return outcome;
              },
            ),
          );
        }
        // This awaits the final skipped facts while storage is still held.
        assertEquals(await f.progress.resumePosition('alice', 'episode'), 0);
        assertEquals(settled, []);
        assertEquals(f.writes.length, 1);
        assertEquals(f.durable(), f.initial);
        assertEquals(f.events, []);
        assertEquals(f.changes, ['episode']);
        f.release.resolve();
        const outcomes = await Promise.all(receipts);
        const attempts = Math.min(failedWrites + 1, marks);
        assertEquals(f.writes.length, attempts);
        for (let i = 0; i < marks; i++) {
          if (i < failedWrites) {
            const outcome = outcomes[i];
            assert('error' in outcome && outcome.error instanceof Error);
            assertEquals(outcome.error.message, `write ${i + 1} failed`);
          } else {
            assertEquals(outcomes[i], { row: f.durable() });
          }
        }
        const committed = failedWrites < marks;
        assertEquals(f.events, committed ? [f.durable()] : []);
        assertEquals(
          f.changes.length,
          Math.min(failedWrites + 1, marks),
          'only actual updates announce logical changes',
        );
        assertEquals(
          f.durable(),
          committed
            ? {
              positionMs: 120000,
              isPlayed: true,
              changedAtMs: 100 + attempts,
            }
            : f.initial,
        );
        await f.progress.drain();
        assertEquals(
          f.failures,
          [],
          'public receipts do not log native failures',
        );
        const before = f.writes.length;
        if (committed) {
          assertEquals(
            await f.progress.markPlayed('alice', 'episode'),
            f.durable(),
          );
          assertEquals(f.writes.length, before, 'durable dedup writes nothing');
        }
      } finally {
        f.release.resolve();
        await Promise.all(receipts);
        await f.progress.close();
      }
    });
  }
}

for (const unmoved of [false, true]) {
  Deno.test(`progress played receipt: failed played patch recovers durable position through unmoved=${unmoved}`, async () => {
    const f = playedWriteFixture(1);
    const first = observePlayedWrite(
      f.progress.patch('alice', 'episode', { positionMs: 3599999 }),
    );
    let later: ReturnType<typeof observePlayedWrite> | undefined;
    try {
      await f.entered.promise;
      if (unmoved) {
        f.progress.capture({
          userId: 'alice',
          episodeId: 'episode',
          positionMs: 999,
          durationMs: null,
          moved: Promise.resolve(false),
        });
      }
      later = observePlayedWrite(f.progress.markPlayed('alice', 'episode'));
      assertEquals(await f.progress.resumePosition('alice', 'episode'), 0);
      assertEquals(f.writes.length, 1);
      f.release.resolve();
      const failed = await first;
      assert('error' in failed);
      assertEquals(await later, { row: f.durable() });
      assertEquals(f.durable(), {
        positionMs: 120000,
        isPlayed: true,
        changedAtMs: 102,
      });
      assertEquals(f.writes.map((row) => row.positionMs), [3599999, 120000]);
      assertEquals(f.changes, ['episode', 'episode']);
      assertEquals(f.events, [f.durable()]);
      assertEquals(f.failures, []);
    } finally {
      f.release.resolve();
      await first;
      await later;
      await f.progress.close();
    }
  });
}

for (const failure of ['read', 'target', 'missing target'] as const) {
  Deno.test(`progress played receipt: failed predecessor propagates recovery ${failure}`, async () => {
    const f = playedWriteFixture(1);
    const first = observePlayedWrite(f.progress.markPlayed('alice', 'episode'));
    let later: ReturnType<typeof observePlayedWrite> | undefined;
    try {
      await f.entered.promise;
      later = observePlayedWrite(f.progress.markPlayed('alice', 'episode'));
      assertEquals(await f.progress.resumePosition('alice', 'episode'), 0);
      if (failure === 'read') {
        f.store.getMany = () =>
          Promise.reject(new Error('durable read failed'));
      } else {
        f.store.target = () =>
          failure === 'target'
            ? Promise.reject(new Error('target failed'))
            : Promise.resolve(null);
      }
      f.release.resolve();
      assert('error' in await first);
      const outcome = await later;
      if (failure === 'missing target') {
        assertEquals(outcome, { row: null });
      } else {
        assert('error' in outcome && outcome.error instanceof Error);
        assertEquals(
          outcome.error.message,
          failure === 'read' ? 'durable read failed' : 'target failed',
        );
      }
      assertEquals(f.writes.length, 1);
      assertEquals(f.durable(), f.initial);
      assertEquals(f.events, []);
      assertEquals(f.changes, ['episode']);
    } finally {
      f.release.resolve();
      await first;
      await later;
      await f.progress.close();
    }
  });
}

function readLifetimeFixture(method: 'get' | 'getMany' | 'resumePosition') {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  let readCalls = 0;
  const service = createPodcastProgress({
    podcastProgress: standIn({
      started: () => Promise.resolve([]),
      target: () => Promise.resolve({ durationMs: 1200000 }),
      async getMany() {
        readCalls++;
        if (readCalls === 1) {
          entered.resolve();
          await release.promise;
          events.push('read released');
        }
        return {
          episode: { positionMs: 123, isPlayed: false, changedAtMs: 1 },
        };
      },
      set: (_userId, _episodeId, row) => Promise.resolve(row),
    }),
  }, createNotify());
  function read() {
    if (method === 'get') return service.get('user', 'episode');
    if (method === 'getMany') return service.getMany('user', ['episode']);
    return service.resumePosition('user', 'episode');
  }
  return {
    service,
    entered,
    release,
    events,
    read,
    readCalls: () => readCalls,
  };
}

async function progressTaskBoundary() {
  // Settle immediate fake-store jobs without releasing a held native receipt.
  // This is an event-order checkpoint, not an elapsed-time assertion.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function keyedProgressFixture() {
  const rows = new Map<string, PodcastProgressRow>();
  const writes: string[] = [];
  const events: unknown[] = [];
  const failures: unknown[] = [];
  const notify = createNotify();
  const store = {
    started: () => Promise.resolve([]),
    target: () => Promise.resolve({ durationMs: 3600000 }),
    getMany(userId: string, episodeIds: string[]) {
      return Promise.resolve(Object.fromEntries(
        episodeIds.flatMap((episodeId) => {
          const row = rows.get(`${userId}/${episodeId}`);
          return row ? [[episodeId, row]] : [];
        }),
      ));
    },
    set(userId: string, episodeId: string, row: PodcastProgressRow) {
      writes.push(`${userId}/${episodeId}/${row.positionMs}/${row.isPlayed}`);
      rows.set(`${userId}/${episodeId}`, row);
      return Promise.resolve(row);
    },
  };
  notify.subscribe((types, keys, audience) => {
    assert(keys);
    assert(audience && typeof audience === 'object');
    const episodeId = keys['podcast-progress']![0];
    events.push({
      types,
      keys,
      audience,
      row: rows.get(`${audience?.userId}/${episodeId}`),
    });
  });
  const progress = createPodcastProgress(
    { podcastProgress: standIn(store) },
    notify,
    {
      event: (_name, facts) => failures.push(facts),
    },
  );
  return { progress, store, rows, writes, events, failures };
}

for (const durable of ['unplayed', 'played', 'missing'] as const) {
  Deno.test(`progress pending fallback: rejected cutoff resumes durable ${durable} row and preserves later manual flags`, async () => {
    const f = keyedProgressFixture();
    const cutoff = Promise.withResolvers<number>();
    const positionMs = durable === 'missing' ? 0 : 900000;
    if (durable !== 'missing') {
      f.rows.set('alice/one', {
        positionMs,
        isPlayed: durable === 'played',
        changedAtMs: 7,
      });
    }
    f.progress.capture({
      userId: 'alice',
      episodeId: 'one',
      positionMs: cutoff.promise,
      durationMs: null,
    });
    const resume = f.progress.resumePosition('alice', 'one').then(
      (position) => ({ position }),
      (error: unknown) => ({ error }),
    );
    await progressTaskBoundary();
    const later = f.progress.patch('alice', 'one', { isPlayed: false });
    try {
      // Both consumers must already be waiting on the native facts.
      await progressTaskBoundary();
      cutoff.reject(new Error('native cutoff failed'));
      assertEquals(await resume, {
        position: durable === 'unplayed' ? 900000 : 0,
      });
      assertEquals((await later)?.positionMs, positionMs);
      await f.progress.drain();
      assertEquals(f.failures.length, 1);
      assertEquals(
        f.events.length,
        1,
        'failed captures emit no committed event',
      );
      await f.progress.patch('alice', 'one', { isPlayed: true });
      assertEquals(f.rows.get('alice/one')?.positionMs, positionMs);
      assertEquals(await f.progress.resumePosition('alice', 'one'), 0);
    } finally {
      cutoff.resolve(0);
      await resume;
      await later;
      await f.progress.close();
    }
  });
}

for (const readFails of [false, true]) {
  Deno.test(`progress pending fallback: Play uses durable source offset or rejects durable read failure (${readFails})`, async () => {
    const f = keyedProgressFixture();
    const cutoff = Promise.withResolvers<number>();
    const durable = { positionMs: 900000, isPlayed: false, changedAtMs: 7 };
    f.rows.set('alice/one', durable);
    const player = createPlayer({ now: () => 0, monotonicNow: () => 0 });
    const playback = createPlayback({
      player,
      cfg: {},
      nowPlaying: {} as NowPlaying,
      library: { getSong: () => Promise.resolve(null) },
      podcastProgress: f.progress,
    });
    let play: Promise<{ ok: boolean } | { error: unknown }> | undefined;
    try {
      const [entry] = await playback.queueAddSources([{
        reference: { kind: 'episode', id: 'one' },
        facts: {
          kind: 'episode',
          channelId: 'show',
          title: 'one',
          artistName: 'Show',
          durationMs: 3600000,
        },
      }]);
      f.progress.capture({
        userId: 'alice',
        episodeId: 'one',
        positionMs: cutoff.promise,
        durationMs: null,
      });
      await progressTaskBoundary();
      if (readFails) {
        f.store.getMany = () =>
          Promise.reject(new Error('durable read failed'));
      }
      let finished = false;
      const started = Promise.resolve(playback.play({
        kind: 'http',
        userId: 'alice',
        user: 'alice',
      })).then(
        () => ({ ok: true }),
        (error: unknown) => ({ error }),
      ).finally(() => {
        finished = true;
      });
      play = started;
      await progressTaskBoundary();
      assertEquals(finished, false, 'Play awaits the accepted native cutoff');
      cutoff.reject(new Error('native cutoff failed'));
      const outcome = await started;
      if (readFails) {
        assert('error' in outcome && outcome.error instanceof Error);
        assertEquals(outcome.error.message, 'durable read failed');
        assertEquals(
          playback.openSource(entry.id, player.status().generation),
          null,
          'failed lookup must not publish a zero-offset source',
        );
      } else {
        assertEquals(outcome, { ok: true });
        assertEquals(
          playback.openSource(entry.id, player.status().generation)?.startMs,
          900000,
        );
        assertEquals(player.status().itemProgressMs, 900000);
      }
      await f.progress.drain();
      assertEquals(f.rows.get('alice/one'), durable);
      assertEquals(f.events, []);
      assertEquals(f.failures.length, 1);
    } finally {
      cutoff.resolve(0);
      await play;
      await playback.close();
      await f.progress.close();
    }
  });
}

Deno.test('progress pending fallback: close joins the admitted resume durable read after cutoff rejection', async () => {
  const f = keyedProgressFixture();
  const cutoff = Promise.withResolvers<number>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const durable = { positionMs: 900000, isPlayed: false, changedAtMs: 7 };
  f.rows.set('alice/one', durable);
  f.progress.capture({
    userId: 'alice',
    episodeId: 'one',
    positionMs: cutoff.promise,
    durationMs: null,
  });
  // Let capture's initial durable read finish before holding the fallback.
  await progressTaskBoundary();
  const readMany = f.store.getMany;
  f.store.getMany = async (...args) => {
    entered.resolve();
    await release.promise;
    return await readMany(...args);
  };
  const resume = f.progress.resumePosition('alice', 'one').then(
    (position) => ({ position }),
    (error: unknown) => ({ error }),
  );
  let closed = false;
  let close: Promise<void> | undefined;
  try {
    await progressTaskBoundary();
    close = f.progress.close().then(() => {
      closed = true;
    });
    cutoff.reject(new Error('native cutoff failed'));
    await progressTaskBoundary();
    assertEquals(closed, false, 'fallback read stays in the accepted lifetime');
    // Check entry without waiting on a barrier that the old code never enters.
    let reading = false;
    void entered.promise.then(() => {
      reading = true;
    });
    await Promise.resolve();
    assertEquals(reading, true, 'resume must enter durable fallback');
    release.resolve();
    assertEquals(await resume, { position: 900000 });
    await close;
    assertEquals(f.rows.get('alice/one'), durable);
    assertEquals(f.events, []);
  } finally {
    cutoff.resolve(0);
    release.resolve();
    await resume;
    await close;
    await f.progress.close();
  }
});

Deno.test('progress pending fallback: durable read rejection propagates to resume and acceptance instead of zero', async () => {
  const f = keyedProgressFixture();
  const cutoff = Promise.withResolvers<number>();
  f.rows.set('alice/one', {
    positionMs: 900000,
    isPlayed: false,
    changedAtMs: 7,
  });
  f.progress.capture({
    userId: 'alice',
    episodeId: 'one',
    positionMs: cutoff.promise,
    durationMs: null,
  });
  await progressTaskBoundary();
  f.store.getMany = () => Promise.reject(new Error('durable read failed'));
  const resume = assertRejects(
    () => f.progress.resumePosition('alice', 'one'),
    Error,
    'durable read failed',
  );
  // Attach a rejection observer immediately even while cutoff is held.
  const resumeOutcome = resume.then(
    () => null,
    (error: unknown) => error,
  );
  await progressTaskBoundary();
  const later = assertRejects(
    () => f.progress.patch('alice', 'one', { isPlayed: false }),
    Error,
    'durable read failed',
  );
  try {
    await progressTaskBoundary();
    cutoff.reject(new Error('native cutoff failed'));
    assertEquals(await resumeOutcome, null);
    await later;
    await f.progress.drain();
    assertEquals(f.rows.get('alice/one')?.positionMs, 900000);
    assertEquals(f.events, []);
    await assertRejects(
      () => f.progress.resumePosition('alice', 'one'),
      Error,
      'durable read failed',
    );
  } finally {
    cutoff.resolve(0);
    await resumeOutcome;
    await later;
    await f.progress.close();
  }
});

for (const join of ['drain', 'close'] as const) {
  Deno.test(`progress keyed writes: ${join} joins held Alice1 while independent keys commit private events`, async () => {
    const f = keyedProgressFixture();
    const cutoff = Promise.withResolvers<number>();
    const settled: string[] = [];
    const receipts: Promise<unknown>[] = [];
    f.progress.capture({
      userId: 'alice',
      episodeId: 'one',
      positionMs: cutoff.promise,
      durationMs: 3600000,
    });
    receipts.push(
      f.progress.patch('alice', 'one', { isPlayed: true }).then((row) => {
        settled.push('alice/one');
        return row;
      }),
    );
    const independent = [['bob', 'one'], ['bob', 'two'], ['alice', 'two']];
    for (const [userId, episodeId] of independent) {
      receipts.push(
        f.progress.patch(userId, episodeId, { positionMs: 900000 }).then(
          (row) => {
            settled.push(`${userId}/${episodeId}`);
            return row;
          },
        ),
      );
    }
    const joined = f.progress[join]().then(() => settled.push(join));
    try {
      await progressTaskBoundary();
      assertEquals(settled, ['bob/one', 'bob/two', 'alice/two']);
      assertEquals(f.rows.has('alice/one'), false);
      assertEquals(
        f.events,
        independent.map(([userId, episodeId]) => ({
          types: ['podcast-progress'],
          keys: { 'podcast-progress': [episodeId] },
          audience: { userId },
          row: f.rows.get(`${userId}/${episodeId}`),
        })),
      );
      cutoff.resolve(600000);
      await Promise.all(receipts);
      await joined;
      assertEquals(f.writes, [
        'bob/one/900000/false',
        'bob/two/900000/false',
        'alice/two/900000/false',
        'alice/one/600000/false',
        'alice/one/600000/true',
      ]);
      assertEquals(f.events.length, 5);
      for (const [index, isPlayed] of [false, true].entries()) {
        assertObjectMatch(f.events[3 + index] as Record<string, unknown>, {
          types: ['podcast-progress'],
          keys: { 'podcast-progress': ['one'] },
          audience: { userId: 'alice' },
          row: { positionMs: 600000, isPlayed },
        });
      }
      assertEquals(settled.at(-1), join);
      if (join === 'drain') {
        // Reuse every emptied lane: completed entries cannot retain old facts.
        for (const [userId, episodeId] of [...independent, ['alice', 'one']]) {
          await f.progress.patch(userId, episodeId, { positionMs: 123 });
        }
        await f.progress.drain();
        assertEquals([...f.rows.values()].map((row) => row.positionMs), [
          123,
          123,
          123,
          123,
        ]);
      }
    } finally {
      cutoff.resolve(600000);
      await Promise.all(receipts);
      await joined;
      await f.progress.close();
    }
  });
}

Deno.test('progress keyed writes: drain joins lanes admitted while it awaits an earlier lane', async () => {
  const f = keyedProgressFixture();
  const first = Promise.withResolvers<number>();
  const later = Promise.withResolvers<number>();
  let drained = false;
  f.progress.capture({
    userId: 'alice',
    episodeId: 'one',
    positionMs: first.promise,
    durationMs: null,
  });
  const drain = f.progress.drain().then(() => {
    drained = true;
  });
  try {
    f.progress.capture({
      userId: 'bob',
      episodeId: 'two',
      positionMs: later.promise,
      durationMs: null,
    });
    first.resolve(123);
    await progressTaskBoundary();
    assertEquals(f.rows.get('alice/one')?.positionMs, 123);
    assertEquals(drained, false, 'later admitted lane is still owned by drain');
    later.resolve(456);
    await drain;
    assertEquals(f.rows.get('bob/two')?.positionMs, 456);
  } finally {
    first.resolve(123);
    later.resolve(456);
    await drain;
    await f.progress.close();
  }
});

Deno.test('progress keyed writes: old completion preserves a reentrant same-key lane and pending facts', async () => {
  const f = keyedProgressFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cutoff = Promise.withResolvers<number>();
  const realSet = f.store.set;
  f.store.set = async (...args) => {
    if (args[2].positionMs === 123) {
      entered.resolve();
      await release.promise;
    }
    return await realSet(...args);
  };
  let reentered = false;
  f.progress.subscribe(() => {
    if (reentered) return;
    reentered = true;
    f.progress.capture({
      userId: 'alice',
      episodeId: 'one',
      positionMs: cutoff.promise,
      durationMs: null,
    });
  });
  const first = f.progress.patch('alice', 'one', { positionMs: 123 });
  let drained = false;
  const drain = f.progress.drain().then(() => {
    drained = true;
  });
  let resume: Promise<number> | undefined;
  let resumed: number | undefined;
  try {
    await entered.promise;
    assertEquals(reentered, true);
    release.resolve();
    await first;
    await progressTaskBoundary();
    resume = f.progress.resumePosition('alice', 'one').then((position) => {
      resumed = position;
      return position;
    });
    await progressTaskBoundary();
    assertEquals(drained, false, 'older tail must not remove newer held lane');
    assertEquals(resumed, undefined, 'older save must not remove newer facts');
    cutoff.resolve(456);
    assertEquals(await resume, 456);
    await drain;
    assertEquals(f.writes, ['alice/one/123/false', 'alice/one/456/false']);
    assertEquals(f.rows.get('alice/one')?.positionMs, 456);
  } finally {
    release.resolve();
    cutoff.resolve(456);
    await first;
    await resume;
    await drain;
    await f.progress.close();
  }
});

Deno.test('progress keyed writes: rejected patch preserves its receipt and does not poison any lane', async () => {
  const f = keyedProgressFixture();
  const cutoff = Promise.withResolvers<number>();
  const realSet = f.store.set;
  f.store.set = (userId, episodeId, row) =>
    row.positionMs === 13
      ? Promise.reject(new Error('patch storage failed'))
      : realSet(userId, episodeId, row);
  f.progress.capture({
    userId: 'alice',
    episodeId: 'one',
    positionMs: cutoff.promise,
    durationMs: null,
  });
  const rejected = assertRejects(
    () => f.progress.patch('bob', 'one', { positionMs: 13 }),
    Error,
    'patch storage failed',
  );
  const peer = f.progress.patch('bob', 'two', { positionMs: 900000 });
  const recovered = f.progress.patch('bob', 'one', { positionMs: 800000 });
  let complete = false;
  const independent = Promise.all([rejected, peer, recovered]).then(() => {
    complete = true;
  });
  try {
    await progressTaskBoundary();
    assertEquals(complete, true);
    assertEquals(f.rows.get('bob/one')?.positionMs, 800000);
    assertEquals(f.rows.get('bob/two')?.positionMs, 900000);
    assertEquals(f.events.length, 2);
    assertEquals(f.failures, [], 'only captures report background failures');
  } finally {
    cutoff.resolve(600000);
    await independent;
    await f.progress.close();
  }
});

for (const independent of ['other user', 'other episode'] as const) {
  Deno.test(`progress core: held cutoff does not block pending resume for ${independent}`, async () => {
    const cutoff = Promise.withResolvers<number>();
    const writes: string[] = [];
    const progress = createPodcastProgress({
      podcastProgress: standIn({
        started: () => Promise.resolve([]),
        target: () => Promise.resolve({ durationMs: 3600000 }),
        getMany: () => Promise.resolve({}),
        set(userId, episodeId, row) {
          writes.push(`${userId}/${episodeId}/${row.positionMs}`);
          return Promise.resolve(row);
        },
      }),
    }, createNotify());
    const userId = independent === 'other user' ? 'bob' : 'alice';
    const episodeId = independent === 'other episode' ? 'two' : 'one';
    let resumed: number | undefined;
    progress.capture({
      userId: 'alice',
      episodeId: 'one',
      positionMs: cutoff.promise,
      durationMs: 3600000,
    });
    progress.capture({
      userId,
      episodeId,
      positionMs: 1500000,
      durationMs: 3600000,
    });
    const resume = progress.resumePosition(userId, episodeId).then(
      (position) => {
        resumed = position;
      },
    );
    try {
      // All fake-store operations resolve immediately. Cross one task boundary
      // to drain their microtasks, without releasing Alice's native receipt.
      // This checks order, not an elapsed-time ceiling.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assertEquals(resumed, 1500000);
      assertEquals(
        writes,
        [`${userId}/${episodeId}/1500000`],
        'independent key persists before the held native cutoff',
      );
      cutoff.resolve(600000);
      await resume;
      await progress.drain();
      assertEquals(writes, [
        `${userId}/${episodeId}/1500000`,
        'alice/one/600000',
      ]);
    } finally {
      cutoff.resolve(600000);
      await resume;
      await progress.close();
    }
  });
}

for (const method of ['get', 'getMany', 'resumePosition'] as const) {
  Deno.test(`progress public read lifetime: close joins blocked ${method}`, async () => {
    const f = readLifetimeFixture(method);
    const read = f.read();
    try {
      await f.entered.promise;
      const close = f.service.close().then(() => f.events.push('close'));
      // An empty operation scope can complete across these microtasks. This is
      // an ordering checkpoint, not an elapsed-time assertion or sleep.
      await Promise.resolve();
      await Promise.resolve();
      assertEquals(f.events, []);
      f.release.resolve();
      await read;
      await close;
      assertEquals(f.events, ['read released', 'close']);
    } finally {
      f.release.resolve();
      await read;
      await f.service.close();
    }
  });

  Deno.test(`progress public read lifetime: closing rejects new ${method}`, async () => {
    const f = readLifetimeFixture(method);
    const read = f.read();
    try {
      await f.entered.promise;
      const close = f.service.close();
      await assertRejects(() => f.read(), Error, 'closed');
      assertEquals(f.readCalls(), 1, 'rejected reads must not reach the store');
      f.release.resolve();
      await read;
      await close;
      await assertRejects(() => f.read(), Error, 'closed');
    } finally {
      f.release.resolve();
      await read;
      await f.service.close();
    }
  });
}

for (const method of ['patch', 'capture'] as const) {
  Deno.test(`progress public read lifetime: accepted ${method} finishes private reads after close fences intake`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const service = createPodcastProgress({
      podcastProgress: standIn({
        started: () => Promise.resolve([]),
        async target() {
          entered.resolve();
          await release.promise;
          return { durationMs: 1200000 };
        },
        getMany() {
          events.push('private read');
          return Promise.resolve({});
        },
        set(_userId, _episodeId, row) {
          events.push('saved');
          return Promise.resolve(row);
        },
      }),
    }, createNotify());
    const write = method === 'patch'
      ? service.patch('user', 'episode', { positionMs: 321 })
      : service.capture({
        userId: 'user',
        episodeId: 'episode',
        positionMs: 321,
        durationMs: 1200000,
      });
    try {
      await entered.promise;
      const close = service.close().then(() => events.push('close'));
      release.resolve();
      await write;
      await close;
      assertEquals(events, ['private read', 'saved', 'close']);
    } finally {
      release.resolve();
      await write;
      await service.close();
    }
  });
}
