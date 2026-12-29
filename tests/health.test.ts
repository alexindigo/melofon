// tests/health.test.ts — in-process contract: the core tree serves /_/health
// from the store's lifecycle and published-save state, never a database query.
import { assertEquals, assertRejects } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { openStore } from '../src/store/index.ts';
import health from '../core/health/get.ts';
import { engineForTesting } from '../src/store/engine.ts';

/** Integral fake instants keep exact millisecond assertions independent of uptime.
 * A fractional native origin plus 10001 can subtract back to 10000.999999999996. */
function healthClock() {
  const descriptor = Object.getOwnPropertyDescriptor(performance, 'now');
  let now = 0;
  Object.defineProperty(performance, 'now', {
    value: () => now,
    configurable: true,
  });
  return {
    advance(milliseconds: number) {
      now += milliseconds;
    },
    [Symbol.dispose]() {
      if (descriptor) Object.defineProperty(performance, 'now', descriptor);
      else Reflect.deleteProperty(performance, 'now');
    },
  };
}

Deno.test('GET /health on the core tree returns {"ok":true} with a live DuckDB', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-health-' });
  const store = await openStore(dir);
  const db = store;
  try {
    const app = await pathfinder({ roots: ['core/'], app: { store, cfg: {} } });
    const res = await app(new Request('http://x/health'));
    assertEquals(res.status, 200);
    assertEquals(await res.json(), { ok: true });
  } finally {
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('GET /health on the core tree is 503 without an open store', async () => {
  const app = await pathfinder({
    roots: ['core/'],
    app: { store: null, cfg: {} },
  });
  const res = await app(new Request('http://x/health'));
  assertEquals(res.status, 503);
  assertEquals(await res.json(), { ok: false });
});

Deno.test('health distinguishes a waiting database, retrying saves and closed stores without ping', async () => {
  const states = [
    {
      open: true,
      waitingMs: 0,
      failed: false,
      pending: 0,
      status: 200,
      body: { ok: true },
    },
    {
      open: true,
      waitingMs: 10000,
      failed: false,
      pending: 2,
      status: 200,
      body: { ok: true },
    },
    {
      open: true,
      waitingMs: 10001,
      failed: false,
      pending: 2,
      status: 200,
      body: { ok: true, database: { waitingMs: 10001 } },
    },
    {
      open: true,
      waitingMs: 30000,
      failed: true,
      pending: 2,
      status: 503,
      body: { ok: false, persistence: { pendingWrites: 2 } },
    },
    {
      open: false,
      waitingMs: 30000,
      failed: true,
      pending: 2,
      status: 503,
      body: { ok: false },
    },
  ];
  for (const row of states) {
    const app = {
      store: {
        ping: () =>
          Promise.reject(new Error('Health entered the database lane')),
        health: () => ({ ok: row.open, waitingMs: row.waitingMs }),
      },
      persistence: {
        health: () => ({ pendingWrites: row.pending }),
        hasFailedWrites: () => row.failed,
      },
    };
    const response = await health(undefined, { app });
    const res = response instanceof Response
      ? response
      : Response.json(response);
    assertEquals(res.status, row.status);
    assertEquals(await res.json(), row.body);
  }
});

Deno.test('health answers during a real held COMMIT and refuses while closing and after close', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-health-held-' });
  const store = await openStore(dir);
  const engine = engineForTesting(store), original = engine.exclusive;
  const held = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let writing: Promise<void> = Promise.resolve();
  let closing: Promise<void> | undefined;
  using clock = healthClock();
  try {
    const app = await pathfinder({ roots: ['core/'], app: { store, cfg: {} } });
    engine.exclusive = (fn) =>
      original((q) =>
        fn({
          ...q,
          async run(sql) {
            if (sql === 'COMMIT') {
              held.resolve();
              await release.promise;
            }
            await q.run(sql);
          },
        })
      );
    writing = store.state.set('health.hold', 'saved');
    await held.promise;
    assertEquals(store.health(), { ok: true, waitingMs: 0 });
    clock.advance(10001);
    // Ping must never be invoked, including through its lexical engine path.
    store.ping = () => Promise.reject(new Error('Health pinged'));
    const response = await app(new Request('http://x/health'));
    assertEquals(response.status, 200);
    assertEquals(await response.json(), {
      ok: true,
      database: { waitingMs: 10001 },
    });
    closing = store.close();
    const whileClosing = await app(new Request('http://x/health'));
    assertEquals(whileClosing.status, 503);
    assertEquals(await whileClosing.json(), { ok: false });
    await assertRejects(
      () => store.users.byId('absent'),
      Error,
      'Store is closed',
    );
    release.resolve();
    await writing;
    await closing;
    const closed = await app(new Request('http://x/health'));
    assertEquals(closed.status, 503);
    assertEquals(await closed.json(), { ok: false });
    await assertRejects(
      () => store.state.get('health.hold'),
      Error,
      'Store is closed',
    );
  } finally {
    release.resolve();
    await writing;
    await closing;
    engine.exclusive = original;
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('health keeps the held slot age across a failed predecessor, snapshot reads and a queued touch', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-health-order-' });
  const store = await openStore(dir);
  const engine = engineForTesting(store), original = engine.exclusive;
  const predecessorHeld = Promise.withResolvers<void>(),
    releasePredecessor = Promise.withResolvers<void>(),
    commitHeld = Promise.withResolvers<void>(),
    releaseCommit = Promise.withResolvers<void>(),
    touchHeld = Promise.withResolvers<void>(),
    releaseTouch = Promise.withResolvers<void>();
  const starts: { slot: number; at: number }[] = [];
  let admitted = 0;
  const work: Promise<unknown>[] = [];
  using clock = healthClock();
  try {
    await store.users.seedFirst('health-user', 'health-user', 'unused');
    engine.exclusive = (fn) => {
      const slot = ++admitted;
      return original((q) => {
        starts.push({ slot, at: performance.now() });
        return fn({
          ...q,
          async run(sql) {
            if (sql === 'COMMIT') {
              commitHeld.resolve();
              await releaseCommit.promise;
            }
            if (sql.startsWith('UPDATE users SET last_access_at')) {
              touchHeld.resolve();
              await releaseTouch.promise;
            }
            await q.run(sql);
          },
        });
      });
    };
    const failed = assertRejects(
      () =>
        engine.exclusive(async () => {
          predecessorHeld.resolve();
          await releasePredecessor.promise;
          throw new Error('predecessor failed');
        }),
      Error,
      'predecessor failed',
    );
    work.push(failed);
    await predecessorHeld.promise;
    clock.advance(3);
    const writing = store.state.set('health.hold', 'saved');
    work.push(writing);
    assertEquals(store.health(), { ok: true, waitingMs: 3 });
    assertEquals(starts, [{ slot: 1, at: 0 }]);
    releasePredecessor.resolve();
    await commitHeld.promise;
    await failed; // The predecessor's final cleanup has already run.
    assertEquals(store.health(), { ok: true, waitingMs: 0 });
    clock.advance(10001);
    assertEquals(await store.state.get('health.hold'), null);
    assertEquals(await store.users.count(), 1);
    const read = engine.exclusive((q) => q.all('SELECT 1 AS n'));
    work.push(read);
    await store.users.noteAccess('health-user', 1800000000000, 0);
    assertEquals(
      admitted,
      4,
      'the SQL read and real touch are accepted, not started',
    );
    assertEquals(starts, [{ slot: 1, at: 0 }, { slot: 2, at: 3 }]);
    assertEquals(store.health(), { ok: true, waitingMs: 10001 });
    assertEquals(health(undefined, { app: { store } }), {
      ok: true,
      database: { waitingMs: 10001 },
    });
    clock.advance(7);
    assertEquals(store.health(), { ok: true, waitingMs: 10008 });
    releaseCommit.resolve();
    await writing;
    assertEquals(await read, [{ n: 1 }]);
    await touchHeld.promise;
    assertEquals(starts, [
      { slot: 1, at: 0 },
      { slot: 2, at: 3 },
      { slot: 3, at: 10011 },
      { slot: 4, at: 10011 },
    ]);
    assertEquals(await store.state.get('health.hold'), 'saved');
    assertEquals(store.health(), { ok: true, waitingMs: 0 });
    clock.advance(11);
    assertEquals(store.health(), { ok: true, waitingMs: 11 });
    releaseTouch.resolve();
    await original(async () => {}); // Drain the accepted fire-and-forget touch.
    assertEquals(store.health(), { ok: true });
    assertEquals(
      (await engine.exclusive((q) =>
        q.all<{ touched: number }>(
          "SELECT epoch_ms(last_access_at)::DOUBLE AS touched FROM users WHERE id='health-user'",
        )
      ))[0].touched,
      1800000000000,
    );
  } finally {
    releasePredecessor.resolve();
    releaseCommit.resolve();
    releaseTouch.resolve();
    await Promise.allSettled(work);
    engine.exclusive = original;
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
