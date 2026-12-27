import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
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
      podcastProgress: {
        target: () => Promise.resolve({ durationMs: 3600000 }),
        getMany: () => Promise.resolve({ episode: row }),
        async set(_user, _episode, row) {
          writes.push(row.positionMs);
          entered.resolve();
          await release.promise;
          return row;
        },
      },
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
    podcastProgress: {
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
    },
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
    podcastProgress: {
      target: () => Promise.resolve({ durationMs: 3600000 }),
      getMany: () => Promise.resolve({}),
      async set(_user, _episode, row) {
        await release.promise;
        events.push('committed');
        return row;
      },
    },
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
      podcastProgress: {
        target: () => Promise.resolve({ durationMs: null }),
        getMany: () => Promise.resolve({}),
        set(_user, _episode, row) {
          saved.push(row.positionMs);
          return Promise.resolve(row);
        },
      },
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

function readLifetimeFixture(method: 'get' | 'getMany' | 'resumePosition') {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  let readCalls = 0;
  const service = createPodcastProgress({
    podcastProgress: {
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
    },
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

for (const independent of ['other user', 'other episode'] as const) {
  Deno.test(`progress core: held cutoff does not block pending resume for ${independent}`, async () => {
    const cutoff = Promise.withResolvers<number>();
    const writes: string[] = [];
    const progress = createPodcastProgress({
      podcastProgress: {
        target: () => Promise.resolve({ durationMs: 3600000 }),
        getMany: () => Promise.resolve({}),
        set(userId, episodeId, row) {
          writes.push(`${userId}/${episodeId}/${row.positionMs}`);
          return Promise.resolve(row);
        },
      },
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
        [],
        'persistence retains household acceptance order',
      );
      cutoff.resolve(600000);
      await resume;
      await progress.drain();
      assertEquals(writes, [
        'alice/one/600000',
        `${userId}/${episodeId}/1500000`,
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
      podcastProgress: {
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
      },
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
