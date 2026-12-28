import { assert, assertEquals, assertRejects } from '@std/assert';
import type { ArtworkDescription, ArtworkRef } from '../src/artwork.ts';
import {
  artworkDescriptionsEqual,
  type ArtworkQueue,
  createArtworkViews,
  queueArtworkReferences,
} from '../src/artwork-views.ts';
import { createNotify } from '../src/notify.ts';

const song = (id: string): ArtworkRef => ({ kind: 'song', id });
const image = (version = 'one'): ArtworkDescription => ({
  kind: 'image',
  descriptor: {
    sourceHash: 'hash',
    version,
    sourceKind: 'album-file',
    width: 1,
    height: 2,
    mime: 'image/png',
    thumbHash: null,
    dominantColor: null,
  },
});
function queue(
  playerId: number,
  ids: string[],
  currentEntryId: number | null = null,
): ArtworkQueue {
  return {
    playerId,
    currentEntryId,
    items: ids.map((id, i) => ({
      id: i + 1,
      facts: { kind: 'song', song: { id } },
    })),
  };
}
function fixture(
  describePage: (refs: readonly ArtworkRef[]) => Promise<ArtworkDescription[]> =
    (refs) => Promise.resolve(refs.map(() => image())),
) {
  const pages: ArtworkRef[][] = [],
    changes: number[][] = [],
    errors: unknown[] = [];
  const notify = createNotify();
  let queues: ArtworkQueue[] = [];
  const views = createArtworkViews({
    describePage(refs) {
      pages.push([...refs]);
      return describePage(refs);
    },
    changed: (ids) => changes.push(ids),
    log: { event: (_id, facts) => errors.push(facts) },
  });
  views.followQueues(() => queues, notify);
  return {
    views,
    pages,
    changes,
    errors,
    notify,
    hold(next: ArtworkQueue[], event = 'queue') {
      queues = next;
      notify.emit([event], undefined, 'all');
    },
  };
}

Deno.test('artwork views equality compares every fact, including null previews and known absence', () => {
  assert(artworkDescriptionsEqual(image(), image()));
  assert(artworkDescriptionsEqual({ kind: 'missing' }, { kind: 'missing' }));
  assert(!artworkDescriptionsEqual({ kind: 'unknown' }, { kind: 'missing' }));
  const original = image();
  assert(original.kind === 'image');
  for (
    const [key, value] of Object.entries({
      sourceHash: 'other',
      version: 'other',
      sourceKind: 'embedded',
      width: null,
      height: 3,
      mime: 'image/jpeg',
      thumbHash: 'late',
      dominantColor: '#123456',
    })
  ) {
    assert(
      !artworkDescriptionsEqual(original, {
        kind: 'image',
        descriptor: { ...original.descriptor, [key]: value },
      }),
      key,
    );
  }
});

Deno.test('queue artwork selection deduplicates owners and occurrences, maps channels, orders all currents first', () => {
  const a = queue(1, ['a', 'b', 'a'], 2);
  const b: ArtworkQueue = {
    playerId: 2,
    currentEntryId: 9,
    items: [
      { id: 8, facts: { kind: 'web' } },
      { id: 9, facts: { kind: 'episode', channelId: 'show' } },
      { id: 10, facts: { kind: 'episode', channelId: 'show' } },
      { id: 11, facts: { kind: 'song', song: { id: 'a' } } },
    ],
  };
  assertEquals(queueArtworkReferences([a, b]), [
    { ref: song('b'), players: [1] },
    { ref: { kind: 'podcast', id: 'show' }, players: [2] },
    { ref: song('a'), players: [1, 2] },
  ]);
});

Deno.test('artwork views follow learns an already-restored queue in its initial snapshot', async () => {
  const pages: ArtworkRef[][] = [];
  const views = createArtworkViews({
    describePage(refs) {
      pages.push([...refs]);
      return Promise.resolve(refs.map(() => image()));
    },
    changed() {
      throw new Error('initial learning must be silent');
    },
    log: { event() {} },
  });
  try {
    views.followQueues(() => [queue(1, ['a', 'b'], 2)], createNotify());
    await views.idle();
    assertEquals(pages, [[song('b'), song('a')]]);
  } finally {
    await views.close();
  }
});

Deno.test('artwork views publish every changed page value before invoking the owner callback', async () => {
  let value = image();
  let reread: Promise<ArtworkDescription[]> | undefined;
  const views = createArtworkViews({
    describePage: (refs) => Promise.resolve(refs.map(() => value)),
    changed() {
      assertEquals(
        reread,
        undefined,
        'unchanged callback refetch must converge',
      );
      reread = views.lastKnown([song('a'), song('b')]);
    },
    log: { event() {} },
  });
  try {
    views.followQueues(() => [queue(1, ['a', 'b'])], createNotify());
    await views.idle();
    value = image('new');
    await views.lastKnown([song('a'), song('b')]);
    await views.idle();
    assertEquals(await reread, [image('new'), image('new')]);
  } finally {
    await views.close();
  }
});

Deno.test('artwork views prewarm sequential pages of 25, current first, registry changes learn only new holds', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  const f = fixture(async (refs) => {
    if (++calls === 1) {
      entered.resolve();
      await release.promise;
    }
    return refs.map(() => image());
  });
  try {
    const ids = Array.from({ length: 52 }, (_, i) => String(i));
    f.hold([queue(1, ids, 52)], 'players');
    await entered.promise;
    assertEquals(f.pages.length, 1);
    assertEquals(f.pages[0][0], song('51'));
    release.resolve();
    await f.views.idle();
    assertEquals(f.pages.map((page) => page.length), [25, 25, 2]);
    f.hold([queue(1, ids, 1), queue(2, ['0'])], 'player');
    await f.views.idle();
    assertEquals(
      f.pages.length,
      3,
      'events do not refresh existing descriptions',
    );
    assertEquals(f.changes, [], 'initial learning is silent');
  } finally {
    release.resolve();
    await f.views.close();
  }
});

Deno.test('artwork views warm answers copy memory, coalesce ten held reads, announce owners once and converge on refetch', async () => {
  let value = image(), gate: Promise<void> | undefined;
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const f = fixture(async (refs) => {
    if (gate) {
      entered.resolve();
      await gate;
    }
    return refs.map(() => value);
  });
  try {
    f.hold([queue(1, ['a', 'b']), queue(2, ['a'])]);
    await f.views.idle();
    gate = release.promise;
    value = image('new');
    const first = await f.views.lastKnown([song('a')]);
    assertEquals(first, [image()]);
    if (first[0].kind === 'image') {
      first[0].descriptor.version = 'caller mutation';
    }
    await entered.promise;
    for (let n = 0; n < 10; n++) {
      assertEquals(await f.views.lastKnown([song('a')]), [image()]);
    }
    assertEquals(f.pages.length, 2, 'only one check started while held');
    release.resolve();
    await f.views.idle();
    assertEquals(f.pages.length, 3, 'only one trailing check was queued');
    assertEquals(f.changes, [[1, 2]]);
    assertEquals(await f.views.lastKnown([song('a')]), [image('new')]);
    await f.views.idle();
    assertEquals(
      f.changes,
      [[1, 2]],
      'unchanged client refetch cannot announce again',
    );
  } finally {
    release.resolve();
    await f.views.close();
  }
});

Deno.test('artwork views concurrent cold answers join prewarm once and known missing stays warm', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const f = fixture(async (refs) => {
    entered.resolve();
    await release.promise;
    return refs.map(() => ({ kind: 'missing' }));
  });
  try {
    f.hold([queue(1, ['a'])]);
    await entered.promise;
    const reads = Array.from(
      { length: 10 },
      () => f.views.lastKnown([song('a'), song('a')]),
    );
    release.resolve();
    assertEquals(
      await Promise.all(reads),
      reads.map(() => [{ kind: 'missing' }, { kind: 'missing' }]),
    );
    await f.views.idle();
    assertEquals(f.pages, [[song('a')]]);
    assertEquals(await f.views.lastKnown([song('a')]), [{ kind: 'missing' }]);
    await f.views.idle();
    assertEquals(f.changes, []);
  } finally {
    release.resolve();
    await f.views.close();
  }
});

Deno.test('artwork views page differences announce the union of current holders only after all values publish', async () => {
  let value = image();
  const f = fixture((refs) => Promise.resolve(refs.map(() => value)));
  try {
    f.hold([queue(1, ['a', 'b']), queue(2, ['b']), queue(3, ['other'])]);
    await f.views.idle();
    value = image('new');
    const old = await f.views.lastKnown([song('a'), song('b')]);
    assertEquals(old, [image(), image()]);
    await f.views.idle();
    assertEquals(f.changes, [[1, 2]]);
    assertEquals(await f.views.lastKnown([song('a'), song('b')]), [
      image('new'),
      image('new'),
    ]);
    await f.views.idle();
    assertEquals(f.changes, [[1, 2]]);
  } finally {
    await f.views.close();
  }
});

Deno.test('artwork views promote a newly current waiting reference before the next prewarm page', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let first = true;
  const f = fixture(async (refs) => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return refs.map(() => image());
  });
  try {
    const ids = Array.from({ length: 60 }, (_, i) => String(i));
    f.hold([queue(1, ids, 1)]);
    await entered.promise;
    f.hold([queue(1, ids, 60)], 'player');
    release.resolve();
    await f.views.idle();
    assertEquals(f.pages[1][0], song('59'));
    assertEquals(f.pages.flat().length, 60);
  } finally {
    release.resolve();
    await f.views.close();
  }
});

Deno.test('artwork views failed checks keep previous facts, log and permit a later retry; cold failures settle', async () => {
  let fail = false;
  const f = fixture((refs) =>
    fail
      ? Promise.reject(new Error('disk failure'))
      : Promise.resolve(refs.map(() => image()))
  );
  try {
    f.hold([queue(1, ['a'])]);
    await f.views.idle();
    fail = true;
    assertEquals(await f.views.lastKnown([song('a')]), [image()]);
    await f.views.idle();
    assertEquals(f.errors.length, 1);
    assertEquals(f.changes, []);
    f.hold([queue(1, ['a', 'b'])]);
    await assertRejects(
      () => f.views.lastKnown([song('b')]),
      Error,
      'disk failure',
    );
    await f.views.idle();
    fail = false;
    assertEquals(await f.views.lastKnown([song('b')]), [image()]);
    await f.views.idle();
  } finally {
    await f.views.close();
  }
});

Deno.test('artwork views last-holder eviction cancels queued prefetch, keeps shared holds and never retains standalone refs', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const f = fixture(async (refs) => {
    if (refs.some((ref) => ref.id === 'block')) {
      entered.resolve();
      await release.promise;
    }
    return refs.map(() => image());
  });
  try {
    f.hold([queue(1, ['a']), queue(2, ['a'])]);
    await f.views.idle();
    f.hold([queue(2, ['a'])]);
    await f.views.idle();
    assertEquals(f.pages.length, 1);
    f.hold([queue(2, ['a', 'block'])]);
    await entered.promise;
    f.hold([queue(2, ['a', 'block', 'cancel'])]);
    f.hold([queue(2, ['a'])]);
    release.resolve();
    await f.views.idle();
    assertEquals(f.pages.length, 2, 'released queued prefetch did not run');
    f.hold([]);
    await f.views.lastKnown([song('a')]);
    await f.views.lastKnown([song('a')]);
    assertEquals(f.pages.length, 4, 'unheld reads resolve normally each time');
    f.hold([queue(3, ['a'])], 'players');
    await f.views.idle();
    assertEquals(f.pages.length, 5, 'last release forgot the old descriptor');
  } finally {
    release.resolve();
    await f.views.close();
  }
});

Deno.test('artwork views drop and re-add fences an old running check and still settles its admitted cold caller', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  const f = fixture(async (refs) => {
    const version = ++calls === 1 ? 'old' : 'new';
    if (calls === 1) {
      entered.resolve();
      await release.promise;
    }
    return refs.map(() => image(version));
  });
  try {
    f.hold([queue(1, ['a'])]);
    await entered.promise;
    const cold = f.views.lastKnown([song('a')]);
    f.hold([]);
    f.hold([queue(2, ['a'])]);
    const again = f.views.lastKnown([song('a')]);
    release.resolve();
    assertEquals(
      await cold,
      [image('old')],
      'already admitted caller still settles',
    );
    assertEquals(
      await again,
      [image('new')],
      'new identity cannot inherit old work',
    );
    await f.views.idle();
    assertEquals(f.changes, [], 'neither initial description announces');
    assertEquals(await f.views.lastKnown([song('a')]), [image('new')]);
    await f.views.idle();
  } finally {
    release.resolve();
    await f.views.close();
  }
});

Deno.test('artwork views dropped queued cold caller is still owed its first description', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const f = fixture(async (refs) => {
    if (refs[0].id === 'block') {
      entered.resolve();
      await release.promise;
    }
    return refs.map(() => image());
  });
  try {
    f.hold([queue(1, ['block'])]);
    await entered.promise;
    f.hold([queue(1, ['block', 'a'])]);
    const cold = f.views.lastKnown([song('a')]);
    f.hold([]);
    release.resolve();
    assertEquals(await cold, [image()]);
    await f.views.idle();
    assertEquals(f.pages, [[song('block')], [song('a')]]);
    assertEquals(f.changes, []);
  } finally {
    release.resolve();
    await f.views.close();
  }
});

Deno.test('artwork views close unsubscribes, rejects cold waiters, cancels queued checks and joins running work without events', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const f = fixture(async (refs) => {
    entered.resolve();
    await release.promise;
    return refs.map(() => image());
  });
  try {
    f.hold([queue(1, ['a'])]);
    await entered.promise;
    const cold = assertRejects(
      () => f.views.lastKnown([song('a')]),
      DOMException,
      'closed',
    );
    f.hold([queue(1, ['a', 'b'])]);
    const queued = assertRejects(
      () => f.views.lastKnown([song('b')]),
      DOMException,
      'closed',
    );
    let closed = false;
    const closing = f.views.close();
    assertEquals(f.views.close(), closing);
    void closing.then(() => closed = true);
    await Promise.all([cold, queued]);
    assertEquals(closed, false, 'close joins the running description');
    f.hold([queue(3, ['new'])]);
    await assertRejects(
      () => f.views.lastKnown([song('new')]),
      DOMException,
      'closed',
    );
    release.resolve();
    await closing;
    assertEquals(f.pages.length, 1);
    assertEquals(f.changes, []);
  } finally {
    release.resolve();
    await f.views.close();
  }
});

for (const held of [false, true]) {
  Deno.test(`artwork views close settles ${held ? 'released queue' : 'standalone'} cold caller and awaits its running work`, async () => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const f = fixture(async (refs) => {
      entered.resolve();
      await release.promise;
      return refs.map(() => image());
    });
    try {
      if (held) f.hold([queue(1, ['a'])]);
      const cold = assertRejects(
        () => f.views.lastKnown([song('a')]),
        DOMException,
        'closed',
      );
      await entered.promise;
      f.hold([]);
      const closing = f.views.close();
      await cold;
      let closed = false;
      void closing.then(() => closed = true);
      await Promise.resolve();
      assertEquals(closed, false);
      release.resolve();
      await closing;
      assertEquals(f.pages, [[song('a')]]);
      assertEquals(f.changes, []);
    } finally {
      release.resolve();
      await f.views.close();
    }
  });
}
