import { assert, assertEquals, assertRejects } from '@std/assert';
import { createApiClient } from '../web/src/client/api.ts';
import { createEpisodeProgress } from '../web/src/client/episode-progress.ts';
import type { Clock } from '../web/src/client/events.ts';
import { createSession } from '../web/src/client/session.ts';
import type {
  Episode,
  Me,
  PodcastProgress,
} from '../web/src/protocol/types.ts';

function deadlineClock() {
  let now = 1000;
  const timers = new Map<() => void, number>();
  const clock: Clock = {
    now: () => now,
    after(ms, callback) {
      timers.set(callback, now + ms);
      return () => {
        timers.delete(callback);
      };
    },
  };
  return {
    ...clock,
    get timers() {
      return [...timers.values()].map((at) => at - now);
    },
    tick(ms: number) {
      now += ms;
      for (const [callback, at] of timers) {
        if (at <= now) {
          timers.delete(callback);
          callback();
        }
      }
    },
  };
}

async function flush() {
  // Drain finite owner/fetch/json continuations, never advance the app clock.
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

async function signOutFixture(finalize?: () => Promise<void>) {
  const clock = deadlineClock();
  const me = {
    id: 'listener',
    auth: { kind: 'session', sessionId: 'browser' },
  } as Me;
  let row: PodcastProgress = {
    positionMs: 22000,
    isPlayed: false,
    changedAtMs: 1000,
  };
  const episode =
    () => ({ id: 'episode', durationMs: 90000, progress: row } as Episode);
  const calls: { method: string; path: string; init: RequestInit }[] = [];
  const held = Promise.withResolvers<Response>();
  const deliveries: typeof held[] = [];
  const deleted = Promise.withResolvers<Response>();
  const published: PodcastProgress[] = [];
  const order: string[] = [];
  let runningEvents = false;
  let position = 22000;
  const api = createApiClient({
    baseUri: 'http://melofon.home/music/',
    onUnauthorized: () => session.loseSession(),
    fetch(url, init) {
      const path = new URL(url).pathname.split('/api/v1')[1];
      calls.push({ method: init.method!, path, init });
      if (path.endsWith('/progress')) {
        order.push('PUT');
        const delivery = deliveries.length
          ? Promise.withResolvers<Response>()
          : held;
        deliveries.push(delivery);
        return delivery.promise;
      }
      if (init.method === 'DELETE') {
        order.push('DELETE');
        return deleted.promise;
      }
      return Promise.resolve(Response.json(
        path === '/server'
          ? { server: { startedAtMs: 0, uptimeMs: clock.now() } }
          : { me },
      ));
    },
  });
  const events = {
    start() {
      runningEvents = true;
    },
    stop() {
      runningEvents = false;
    },
    onChanged: () => () => {},
    onReconnect: () => () => {},
  };
  const progress = createEpisodeProgress({
    api,
    clock,
    events,
    active: () => session.state.status === 'signed-in',
    enabled: () => true,
    clockOffsetMs: () => 0,
    read: () => Promise.resolve(episode()),
    revalidate: () => Promise.resolve(episode()),
    publish(_id, value) {
      order.push('publish');
      row = value;
      published.push(value);
    },
  });
  const session = createSession({
    api,
    events,
    clock,
    beforeSignOut: finalize ?? progress.close,
    clearPersonal: progress.reset,
  });
  await session.boot();
  const selected = await progress.prepare(
    episode(),
    new AbortController().signal,
    true,
  );
  assertEquals(selected.positionMs, 22000);
  const run = progress.start(
    selected.episode,
    selected.positionMs,
    () => position,
  );
  run.playing();
  position = 28000;
  return {
    api,
    session,
    progress,
    clock,
    calls,
    held,
    deliveries,
    deleted,
    published,
    order,
    resume(value: number) {
      const run = progress.start(episode(), position, () => position);
      run.playing();
      position = value;
    },
    get row() {
      return row;
    },
    get runningEvents() {
      return runningEvents;
    },
    moveTo(value: number) {
      position = value;
    },
    final() {
      const call = calls.find((call) => call.path.endsWith('/progress'));
      assert(call);
      assertEquals(JSON.parse(String(call.init.body)), { positionMs: 28000 });
      assertEquals(call.init.keepalive, true);
      return call;
    },
  };
}

Deno.test('page return sign-out joins the third cycle receipt, not a pending or completed old close', async () => {
  const f = await signOutFixture();
  const generation = f.api.generation;
  const first = f.progress.close();
  f.resume(29000);
  const second = f.progress.close();
  assertEquals(f.deliveries.length, 2);
  f.deliveries[0].resolve(Response.json({
    progress: { positionMs: 28000, isPlayed: false, changedAtMs: 2000 },
  }));
  await first;
  f.resume(30000);
  const signingOut = f.session.signOut();
  assertEquals(f.deliveries.length, 3);
  assertEquals(
    f.calls.filter((call) => call.path.endsWith('/progress')).map((call) => ({
      body: JSON.parse(String(call.init.body)),
      keepalive: call.init.keepalive,
    })),
    [
      { body: { positionMs: 28000 }, keepalive: true },
      { body: { positionMs: 29000 }, keepalive: true },
      { body: { positionMs: 30000 }, keepalive: true },
    ],
  );
  f.deliveries[1].resolve(Response.json({
    progress: { positionMs: 29000, isPlayed: false, changedAtMs: 2001 },
  }));
  await second;
  await flush();
  assertEquals(f.api.generation, generation);
  assertEquals(f.order.includes('DELETE'), false);
  assertEquals(
    f.clock.timers,
    [2000],
    'existing deadline still bounds the current receipt',
  );
  const canonical = { positionMs: 30000, isPlayed: false, changedAtMs: 2002 };
  f.deliveries[2].resolve(Response.json({ progress: canonical }));
  await flush();
  assertEquals(f.row, canonical);
  // Each newer place ended the unanswered save before it.
  assertEquals(f.order, ['PUT', 'PUT', 'PUT', 'publish', 'DELETE']);
  assert(f.api.generation > generation);
  assertEquals(f.clock.timers, []);
  f.deleted.resolve(new Response(null, { status: 204 }));
  await signingOut;
  assertEquals(f.session.state.status, 'signed-out');
  f.session.dispose();
});

Deno.test('sign-out progress: final canonical receipt publishes before generation and DELETE; busy excludes concurrent cookie writes', async () => {
  const f = await signOutFixture();
  const generation = f.api.generation;
  const signingOut = f.session.signOut();
  assertEquals(f.session.state.isSigningOut, true);
  assertEquals(f.session.state.status, 'signed-in');
  const final = f.final();
  await f.session.signOut();
  await f.session.signIn('other', 'password', 'Browser');
  await flush();
  assertEquals(f.order, ['PUT']);
  assertEquals(f.api.generation, generation);
  assertEquals(f.runningEvents, true);
  assertEquals(f.clock.timers, [2000]);
  assertEquals(f.row.positionMs, 22000);
  const canonical = { positionMs: 28000, isPlayed: false, changedAtMs: 12345 };
  f.held.resolve(Response.json({ progress: canonical }));
  await flush();
  assertEquals(f.order, ['PUT', 'publish', 'DELETE']);
  assertEquals(f.row, canonical);
  assertEquals(f.published, [canonical]);
  assert(f.api.generation > generation);
  assertEquals(f.clock.timers, []);
  assertEquals(
    f.session.state.isSigningOut,
    true,
    'DELETE remains governed by its existing receipt',
  );
  assertEquals(final.init.signal?.aborted, false);
  f.deleted.resolve(new Response(null, { status: 204 }));
  await signingOut;
  assertEquals(f.session.state.status, 'signed-out');
  assertEquals(f.session.state.isSigningOut, false);
  f.session.dispose();
});

Deno.test('sign-out progress: failed final PUT is best effort and cancels the deadline', async () => {
  const f = await signOutFixture();
  const signingOut = f.session.signOut();
  f.final();
  f.held.reject(new TypeError('Offline'));
  await flush();
  assertEquals(f.order, ['PUT', 'DELETE']);
  assertEquals(f.clock.timers, []);
  assertEquals(f.row.positionMs, 22000);
  f.deleted.resolve(new Response(null, { status: 204 }));
  await signingOut;
  assertEquals(f.session.state.status, 'signed-out');
  f.session.dispose();
});

for (const late of ['success', 'failure'] as const) {
  Deno.test(`sign-out progress: unanswered save expires at injected deadline and late ${late} is fenced from new login`, async () => {
    const f = await signOutFixture();
    const generation = f.api.generation;
    const signingOut = f.session.signOut();
    const final = f.final();
    f.clock.tick(1999);
    await flush();
    assertEquals(f.order, ['PUT']);
    assertEquals(final.init.signal?.aborted, false);
    f.clock.tick(1);
    await flush();
    assertEquals(f.order, ['PUT', 'DELETE']);
    assert(f.api.generation > generation);
    assertEquals(final.init.signal?.aborted, true);
    assertEquals(f.clock.timers, []);
    f.deleted.resolve(new Response(null, { status: 204 }));
    await signingOut;
    await f.session.signIn('listener', 'password', 'New browser');
    if (late === 'success') {
      f.held.resolve(Response.json({
        progress: { positionMs: 28000, isPlayed: false, changedAtMs: 90000 },
      }));
    } else f.held.reject(new TypeError('Late failure'));
    await flush();
    assertEquals(f.session.state.status, 'signed-in');
    assertEquals(f.published, []);
    assertEquals(f.row.positionMs, 22000);
    await f.progress.close();
    assertEquals(
      f.order,
      ['PUT', 'DELETE'],
      'no old final write enters the new lifetime',
    );
    f.session.dispose();
  });
}

for (const outcome of ['reject', 'throw', 'never'] as const) {
  Deno.test(`sign-out progress: callback ${outcome} cannot prevent DELETE or leak a timer`, async () => {
    const pending = Promise.withResolvers<void>();
    const f = await signOutFixture(() => {
      if (outcome === 'throw') throw new Error('Stop failed');
      return pending.promise;
    });
    const signingOut = f.session.signOut();
    // Attach immediately so the old implementation's failure is observed.
    const result = signingOut.then(() => undefined, (error) => error);
    if (outcome === 'reject') pending.reject(new Error('Stop failed'));
    if (outcome === 'never') {
      f.clock.tick(2000);
      await flush();
      pending.reject(new Error('Late stop failure'));
    }
    await flush();
    assertEquals(f.order, ['DELETE']);
    // The playback cadence is separate from the canceled finalization timer.
    assertEquals(f.clock.timers.includes(2000), false);
    f.deleted.resolve(new Response(null, { status: 204 }));
    assertEquals(await result, undefined);
    assertEquals(f.clock.timers, []);
    f.session.dispose();
  });
}

Deno.test('sign-out progress: DELETE failure retains existing session behavior after the final save', async () => {
  const f = await signOutFixture();
  const signingOut = f.session.signOut();
  const rejected = assertRejects(() => signingOut, TypeError, 'Delete offline');
  f.final();
  f.held.resolve(Response.json({ progress: f.row }));
  await flush();
  assertEquals(f.order, ['PUT', 'publish', 'DELETE']);
  f.deleted.reject(new TypeError('Delete offline'));
  await rejected;
  assertEquals(f.session.state.status, 'signed-in');
  assertEquals(f.session.state.isSigningOut, false);
  assertEquals(f.runningEvents, true);
  assertEquals(f.clock.timers, []);
  f.session.dispose();
});

Deno.test('sign-out progress: waits for the newest place, not for the one it replaced', async () => {
  const f = await signOutFixture();
  f.progress.hidden();
  const replaced = f.final();
  f.moveTo(31000);
  const signingOut = f.session.signOut();
  assertEquals(replaced.init.signal?.aborted, true);
  const [, newest] = f.calls.filter((call) => call.path.endsWith('/progress'));
  assertEquals(JSON.parse(String(newest.init.body)), { positionMs: 31000 });
  assertEquals(newest.init.keepalive, true);
  await flush();
  assertEquals(f.order, ['PUT', 'PUT'], 'the replaced one ends no waiting');
  assert(f.clock.timers.includes(2000));
  const canonical = { positionMs: 31000, isPlayed: false, changedAtMs: 12345 };
  f.deliveries[1].resolve(Response.json({ progress: canonical }));
  await flush();
  assertEquals(f.order, ['PUT', 'PUT', 'publish', 'DELETE']);
  assertEquals(f.published, [canonical]);
  f.deleted.resolve(new Response(null, { status: 204 }));
  await signingOut;
  f.session.dispose();
});
