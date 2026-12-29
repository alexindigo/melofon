import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { createApiClient } from '../web/src/client/api.ts';
import {
  type Clock,
  createEventBus,
  type EventSocket,
  type Invalidations,
} from '../web/src/client/events.ts';
import { createPreferences } from '../web/src/client/preferences.ts';
import {
  createRouter,
  type NavigationEnvironment,
} from '../web/src/client/router.ts';
import {
  createSession,
  estimateClockOffset,
} from '../web/src/client/session.ts';
import { createState } from '../web/src/client/state.ts';
import { hasFeature, hasRight } from '../web/src/protocol/capabilities.ts';
import {
  ApiError,
  originGuidance,
  retryAfterSeconds,
} from '../web/src/protocol/errors.ts';
import {
  eventCollections,
  type Me,
  type PreferencesSnapshot,
  type Server,
} from '../web/src/protocol/types.ts';
import { apiUrl, resolveMediaUrl, wsUrl } from '../web/src/protocol/urls.ts';

const BASE = 'http://melofon.home/music/#/albums';
const me: Me = {
  id: 'u1',
  username: 'admin',
  displayName: 'Admin',
  email: null,
  role: 'admin',
  rights: [],
  lastLoginAtMs: null,
  auth: { kind: 'session', sessionId: 's1' },
  session: { id: 's1', deviceName: 'Browser' },
};
const server: Server = {
  version: '0.0.1',
  api: { version: 1, features: ['personal'] },
  startedAtMs: 3000,
  uptimeMs: 800,
  listens: null,
  hats: null,
  warnings: null,
};
const hello = {
  type: 'hello',
  version: 1,
  api: server.api,
  heartbeatMs: 1000,
  bootId: 'boot-1',
};

function failure(status: number, code: string): Response {
  return Response.json({ code, message: code }, { status });
}

async function settle(): Promise<void> {
  // No wall-clock assertion: let fetch json and owner continuations settle.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

Deno.test('Web protocol: keep the prefix, resolve links against the response, and gate on capabilities', () => {
  assertEquals(
    apiUrl('http://melofon.home/', '/me').href,
    'http://melofon.home/api/v1/me',
  );
  assertEquals(
    apiUrl(BASE, 'songs/tea%2Ftime').href,
    'http://melofon.home/music/api/v1/songs/tea%2Ftime',
  );
  assertEquals(
    wsUrl(BASE, '/events').href,
    'ws://melofon.home/music/api/v1/events',
  );
  assertEquals(
    wsUrl('https://example.test/', '/events').href,
    'wss://example.test/api/v1/events',
  );
  assertEquals(
    resolveMediaUrl(apiUrl(BASE, 'videos/2/playback').href, 'hls.m3u8?v=1')
      .pathname,
    '/music/api/v1/videos/2/hls.m3u8',
  );
  assertThrows(() => apiUrl(BASE, '../me'));
  assertThrows(() => apiUrl(BASE, 'https://example.test/api/v1/me'));
  assertThrows(() => apiUrl(BASE, '/me#details'), TypeError);
  assertThrows(() => wsUrl(BASE, '/events#'), TypeError);
  assertEquals(
    wsUrl(BASE, '/events?name=%23').href,
    'ws://melofon.home/music/api/v1/events?name=%23',
  );
  assert(hasFeature(server, 'personal'));
  const other = { ...server, api: { ...server.api, features: ['Personal'] } };
  assert(!hasFeature(other, 'personal') && !hasFeature(null, 'personal'));
  assert(!hasRight(me, 'admin.libraries'));
  assert(
    hasRight(
      { ...me, role: 'user', rights: ['admin.libraries'] },
      'admin.libraries',
    ),
  );
  assert(!hasRight(null, 'admin.libraries'));
});

Deno.test('Web protocol: error envelope, origin diagnostic and integer Retry-After', () => {
  const origin = new ApiError(403, {
    code: 'origin',
    message: 'Denied',
    details: { field: 'header' },
  });
  assertEquals(origin.message, 'Denied');
  assertEquals(origin.details, { field: 'header' });
  assert(originGuidance(origin)?.includes('server.baseUrl'));
  assertEquals(originGuidance(new ApiError(403, 'proxy error')), null);
  assertEquals(new ApiError(503, 'proxy error').code, 'http_error');
  assertEquals(retryAfterSeconds('60'), 60);
  assertEquals(retryAfterSeconds('0'), 0);
  for (const header of [null, '', '-1', '2.5', '1e2', '9007199254740992']) {
    assertEquals(retryAfterSeconds(header), null);
  }
});

Deno.test('Web state: synchronous snapshot and isolated key subscription', () => {
  const store = createState({ time: 0, title: 'Albums' });
  const titles: string[] = [];
  const output: number[] = [];
  const release = store.subscribeKey('title', (value) => titles.push(value));
  store.subscribe((value) => output.push(value.time));
  const initial = store.state;
  store.update({ time: 3 });
  store.update({ time: 3 });
  store.update({ title: 'Radio' });
  release();
  store.update({ title: 'Podcasts' });
  assertEquals(initial, { time: 0, title: 'Albums' });
  assertEquals(store.state, { time: 3, title: 'Podcasts' });
  assertEquals(titles, ['Radio']);
  assertEquals(output, [3, 3, 3]);
});

Deno.test('Web API: queue priorities, reserved interactive slots, cache policy and queued abort', async () => {
  const calls: {
    url: string;
    init: RequestInit;
    respond: (r: Response) => void;
  }[] = [];
  const api = createApiClient({
    baseUri: BASE,
    onUnauthorized() {},
    fetch(url, init) {
      const reply = Promise.withResolvers<Response>();
      calls.push({ url, init, respond: reply.resolve });
      return reply.promise;
    },
  });
  const bg = Array.from(
    { length: 5 },
    (_, i) => api.request(`/albums?offset=${i}`, { priority: 'background' }),
  );
  const cancel = new AbortController();
  const aborted = api.request('/artists', {
    priority: 'background',
    signal: cancel.signal,
  });
  const normal = api.request('/albums?sort=recent');
  assertEquals(calls.length, 4);
  cancel.abort();
  await assertRejects(() => aborted, DOMException);
  const actions = Array.from(
    { length: 3 },
    () =>
      api.request('/players/1/play', {
        method: 'POST',
        priority: 'interactive',
        body: {},
      }),
  );
  assertEquals(calls.length, 6);
  assertEquals(calls[0].init.cache, 'no-cache');
  assertEquals(calls[4].init.body, '{}');
  assertEquals(calls[4].init.credentials, 'same-origin');
  assertEquals(calls[4].init.headers, { 'Content-Type': 'application/json' });
  calls[4].respond(new Response(null, { status: 204 }));
  const reply = await actions[0];
  assertEquals(reply.data, undefined);
  assertEquals(reply.url, 'http://melofon.home/music/api/v1/players/1/play');
  await settle();
  assert(calls[6].url.endsWith('/play'));
  calls[0].respond(Response.json({ albums: [] }));
  await bg[0];
  await settle();
  assert(calls[7].url.endsWith('sort=recent'));
  assertEquals(calls[7].init.cache, 'no-store');
  calls[7].respond(Response.json({ albums: [] }));
  await normal;
  await settle();
  assert(calls[8].url.endsWith('offset=4'));
  for (const i of [1, 2, 3, 5, 6, 8]) calls[i].respond(Response.json({}));
  await Promise.all([...bg, ...actions]);
});

Deno.test('Web API: an unload keepalive reaches fetch immediately under load', async () => {
  const calls: { init: RequestInit; respond: (response: Response) => void }[] =
    [];
  const api = createApiClient({
    baseUri: BASE,
    onUnauthorized() {},
    fetch(_url, init) {
      const reply = Promise.withResolvers<Response>();
      calls.push({ init, respond: reply.resolve });
      return reply.promise;
    },
  });
  const active = Array.from(
    { length: 6 },
    () => api.request('/me', { priority: 'interactive' }),
  );
  assertEquals(calls.length, 6);
  const queued = api.request('/me', { priority: 'interactive' });
  const save = api.request('/me/queue', {
    method: 'PUT',
    priority: 'interactive',
    body: { positionMs: 1234 },
    keepalive: true,
  });
  assertEquals(calls.length, 7);
  assertEquals(calls[6].init.keepalive, true);
  assertEquals(calls[6].init.body, '{"positionMs":1234}');
  calls[6].respond(new Response(null, { status: 204 }));
  await save;
  await settle();
  assertEquals(calls.length, 7);
  calls[0].respond(new Response(null, { status: 204 }));
  await active[0];
  await settle();
  assertEquals(calls.length, 8);
  for (const call of calls.slice(1)) {
    call.respond(new Response(null, { status: 204 }));
  }
  await Promise.all([...active, queued]);
});

Deno.test('Web API: stale completions cannot leak data or trigger a current session loss', async () => {
  const late = Promise.withResolvers<Response>();
  let unauthorized = 0;
  const api = createApiClient({
    baseUri: BASE,
    onUnauthorized() {
      unauthorized++;
      api.advanceGeneration();
    },
    async fetch(url) {
      if (url.endsWith('/slow')) return await late.promise;
      if (url.endsWith('/limited')) {
        return new Response('{}', {
          status: 429,
          headers: { 'Retry-After': '7' },
        });
      }
      return failure(401, 'unauthenticated');
    },
  });
  const old = api.request('/slow');
  api.advanceGeneration();
  await assertRejects(() => old, DOMException);
  late.resolve(failure(401, 'unauthenticated'));
  await settle();
  assertEquals(unauthorized, 0);
  const retry = await assertRejects(() => api.request('/limited'), ApiError);
  assertEquals(retry.retryAfter, 7);
  await assertRejects(
    () => api.request('/me', { handleUnauthorized: false }),
    ApiError,
  );
  assertEquals(unauthorized, 0);
  await assertRejects(() => api.request('/me'), ApiError, 'unauthenticated');
  assertEquals(unauthorized, 1);
});

Deno.test('Web API: a stalled 401 body is canceled and cannot block the session loss decision', async () => {
  let unauthorized = 0;
  let canceled = 0;
  for (const handleUnauthorized of [false, true]) {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
        },
        cancel() {
          canceled++;
        },
      }),
      { status: 401 },
    );
    const client = createApiClient({
      baseUri: BASE,
      onUnauthorized() {
        unauthorized++;
        client.advanceGeneration();
      },
      fetch: () => Promise.resolve(response),
    });
    const waiting = client.request('/me', { handleUnauthorized });
    // Only a harness guard; no assertion about how quickly the body is canceled.
    const deadline = setTimeout(() => stream.close(), 3000);
    try {
      const error = await assertRejects(() => waiting, ApiError);
      assertEquals(error.status, 401);
      assertEquals(error.code, 'http_error');
      assertEquals(canceled, handleUnauthorized ? 2 : 1);
      assertEquals(unauthorized, handleUnauthorized ? 1 : 0);
    } finally {
      clearTimeout(deadline);
    }
  }
});

function fakeClock(): Clock & { tick(ms: number): void } {
  let at = 0;
  const timers = new Map<() => void, number>();
  return {
    now() {
      return at;
    },
    after(ms, callback) {
      timers.set(callback, at + ms);
      return () => {
        timers.delete(callback);
      };
    },
    tick(ms) {
      const end = at + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1] - b[1])[0];
        if (!next || next[1] > end) break;
        at = next[1];
        timers.delete(next[0]);
        next[0]();
      }
      at = end;
    },
  };
}

function eventFixture(
  probeMe?: Parameters<typeof createEventBus>[0]['probeMe'],
) {
  const clock = fakeClock();
  const sockets: EventSocket[] = [];
  let visible = true;
  let visibility = () => {};
  let status: 'unauthorized' | 'signed-in' | 'unavailable' = 'unavailable';
  let unauthorized = 0;
  let probes = 0;
  const bus = createEventBus({
    baseUri: BASE,
    clock,
    isVisible: () => visible,
    onVisibilityChange(listener) {
      visibility = listener;
      return () => {
        visibility = () => {};
      };
    },
    createSocket(url) {
      assertEquals(url, 'ws://melofon.home/music/api/v1/events');
      const socket: EventSocket = {
        onmessage: null,
        onclose: null,
        close() {},
      };
      sockets.push(socket);
      return socket;
    },
    probeMe(signal) {
      probes++;
      return probeMe?.(signal) ?? Promise.resolve(status);
    },
    onUnauthorized() {
      unauthorized++;
    },
  });
  return {
    bus,
    clock,
    sockets,
    get unauthorized() {
      return unauthorized;
    },
    get probes() {
      return probes;
    },
    setProbe(value: typeof status) {
      status = value;
    },
    setVisible(value: boolean) {
      visible = value;
      visibility();
    },
    send(value: unknown) {
      sockets.at(-1)?.onmessage?.({ data: JSON.stringify(value) });
    },
    close(code: number) {
      sockets.at(-1)?.onclose?.({ code });
    },
  };
}

Deno.test('Web events: hello, all 23 collections, coalescence and whole collection invalidation', () => {
  const f = eventFixture();
  const output: Invalidations[] = [];
  f.bus.onChanged((batch) => output.push(batch));
  f.bus.start();
  f.send({ ...hello, heartbeatMs: -1 });
  assertEquals(f.bus.state.hello, null);
  f.send(hello);
  assertEquals(f.bus.state.hello, hello);
  f.send({ type: 'future' });
  f.send({
    type: 'changed',
    events: Object.fromEntries(
      eventCollections.map((name) => [name, { ids: ['a'], aspects: [] }]),
    ),
  });
  f.send({
    type: 'changed',
    events: {
      players: { ids: ['a', 'b'], aspects: ['state'] },
      queue: { ids: '*', aspects: [] },
      __unknown: { ids: '*', aspects: [] },
    },
  });
  f.send({
    type: 'changed',
    events: {
      players: { ids: ['c'], aspects: ['state', 'volume'] },
      queue: { ids: ['b'], aspects: [] },
      me: { ids: 1 },
    },
  });
  f.clock.tick(49);
  assertEquals(output, []);
  f.clock.tick(1);
  assertEquals(Object.keys(output[0]).length, 23);
  assertEquals(output[0].players, {
    ids: ['a', 'b', 'c'],
    aspects: ['state', 'volume'],
  });
  assertEquals(output[0].queue, { ids: '*', aspects: [] });
  assertEquals(output[0].me, { ids: ['a'], aspects: [] });
  f.bus.stop();
});

Deno.test('Web events: hidden watchdog resync, boot changes on reconnect and 4401', () => {
  const f = eventFixture();
  const reconnects: (boolean | undefined)[] = [];
  f.bus.onReconnect((bootChanged) => reconnects.push(bootChanged));
  f.bus.start();
  f.send(hello);
  f.clock.tick(2000);
  f.send({ type: 'ping' });
  f.clock.tick(2000);
  assertEquals(f.bus.state.hello, hello);
  f.setVisible(false);
  f.clock.tick(90_000);
  assertEquals(f.sockets.length, 1);
  f.setVisible(true);
  f.clock.tick(2999);
  assertEquals(f.bus.state.hello, hello);
  f.clock.tick(1);
  assertEquals(f.bus.state.hello, null);
  f.clock.tick(1000);
  f.send(hello);
  assertEquals(reconnects, [false]);
  assertEquals(f.sockets.length, 2);
  f.close(1006);
  f.clock.tick(1000);
  f.send({ ...hello, bootId: 'new-boot' });
  assertEquals(reconnects, [false, true]);
  f.close(4401);
  f.clock.tick(60_000);
  assertEquals(f.unauthorized, 1);
  assertEquals(f.sockets.length, 3);
});

Deno.test('Web events: failed handshake probes auth, and offline backoff is capped', async () => {
  const f = eventFixture();
  f.bus.start();
  for (const ms of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
    const count = f.sockets.length;
    f.close(1006);
    await settle();
    f.clock.tick(ms - 1);
    assertEquals(f.sockets.length, count);
    f.clock.tick(1);
    assertEquals(f.sockets.length, count + 1);
  }
  f.setProbe('unauthorized');
  f.close(1006);
  await settle();
  f.clock.tick(60_000);
  assertEquals(f.probes, 8);
  assertEquals(f.unauthorized, 1);
  assertEquals(f.sockets.length, 8);
});

Deno.test('Web events: repeated handshake failures do not replace an in-flight auth probe', async () => {
  const pending = Promise.withResolvers<'unauthorized'>();
  const signals: AbortSignal[] = [];
  const f = eventFixture(function probe(signal) {
    signals.push(signal);
    return pending.promise;
  });
  f.bus.start();
  f.close(1006);
  f.clock.tick(1000);
  f.close(1006);
  assertEquals(f.probes, 1);
  assertEquals(signals[0].aborted, false);
  pending.resolve('unauthorized');
  await settle();
  f.clock.tick(60_000);
  assertEquals(f.unauthorized, 1);
  assertEquals(f.sockets.length, 2);
});

Deno.test('Web session: boot, cookie sign-in/out, current-account invalidation, reconnect clock sample', async () => {
  const f = eventFixture();
  let account: Me | null = null;
  let now = 3300;
  let uptimeMs = 800;
  let clears = 0;
  const api = createApiClient({
    baseUri: BASE,
    onUnauthorized() {
      session.loseSession();
    },
    fetch(url, init) {
      if (url.endsWith('/session')) {
        if (init.method === 'DELETE') {
          account = null;
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        assertEquals(JSON.parse(String(init.body)), {
          username: 'admin',
          password: 'test',
          deviceName: 'Browser',
        });
        account = me;
        return Promise.resolve(
          Response.json({ me, key: null }, { status: 201 }),
        );
      }
      if (!account) return Promise.resolve(failure(401, 'unauthenticated'));
      if (url.endsWith('/server')) {
        now += 100;
        return Promise.resolve(
          Response.json({ server: { ...server, uptimeMs } }),
        );
      }
      return Promise.resolve(Response.json({ me: account }));
    },
  });
  const session = createSession({
    api,
    events: f.bus,
    clock: { now: () => now, after: f.clock.after },
    clearPersonal() {
      clears++;
    },
  });
  assertEquals(estimateClockOffset(4700, 4100, 4200), 550);
  await session.boot();
  assertEquals(session.state.status, 'signed-out');
  await session.signIn('admin', 'test', 'Browser');
  assertEquals(session.state.me, me);
  assertEquals(session.state.clockOffsetMs, 450);
  f.send(hello);
  const generation = api.generation;
  account = { ...me, displayName: 'Renamed' };
  f.send({ type: 'changed', events: { me: { ids: [me.id], aspects: [] } } });
  f.clock.tick(50);
  await settle();
  assertEquals(session.state.me?.displayName, 'Renamed');
  assertEquals(api.generation, generation);
  uptimeMs = 950;
  f.close(1006);
  f.clock.tick(1000);
  f.send(hello);
  await settle();
  assertEquals(session.state.clockOffsetMs, 500);
  account = {
    ...me,
    id: 'u2',
    auth: { kind: 'session', sessionId: 's2' },
    session: { id: 's2', deviceName: 'Browser' },
  };
  f.send({ type: 'changed', events: { sessions: { ids: '*', aspects: [] } } });
  f.clock.tick(50);
  await settle();
  assertEquals(session.state.me?.id, 'u2');
  assert(api.generation > generation);
  await session.signOut();
  assertEquals(session.state.status, 'signed-out');
  assertEquals(session.state.clockOffsetMs, 0);
  assertEquals(account, null);
  assertEquals(clears, 4);
  session.dispose();
});

Deno.test('Web preferences: optimistic update, revision conflict merge, live refresh during read, session fence', async () => {
  const { bus, send, clock } = eventFixture();
  const requests: {
    init: RequestInit;
    resolve: (response: Response) => void;
  }[] = [];
  const cache = new Map([['theme', 'light']]);
  const api = createApiClient({
    baseUri: BASE,
    onUnauthorized() {},
    fetch(url, init) {
      assert(url.endsWith('/me/preferences'));
      const { promise, resolve } = Promise.withResolvers<Response>();
      requests.push({ init, resolve });
      return promise;
    },
  });
  const model = createPreferences({
    api,
    events: bus,
    storage: {
      read(key) {
        return cache.get(key) ?? null;
      },
      write(key, value) {
        if (value === null) cache.delete(key);
        else cache.set(key, value);
      },
    },
  });
  const snapshot: PreferencesSnapshot = {
    preferences: { theme: 'system', viewMode: 'grid' },
    revisions: { theme: 1, viewMode: 0 },
    defaults: { theme: 'system', viewMode: 'grid' },
  };
  assertEquals(model.state.theme, 'light');
  model.start();
  requests[0].resolve(Response.json(snapshot));
  await settle();
  assertEquals(cache.get('theme'), 'system');
  model.selectPlayer('player-1');
  assertEquals(cache.get('selectedPlayerId'), 'player-1');
  model.update({ viewMode: 'list' });
  assertEquals(model.state.snapshot?.preferences.viewMode, 'list');
  assertEquals(JSON.parse(String(requests[1].init.body)), {
    preferences: { viewMode: 'list' },
    revisions: { viewMode: 0 },
  });
  requests[1].resolve(failure(409, 'revision_conflict'));
  await settle();
  const fresh = {
    ...snapshot,
    preferences: { ...snapshot.preferences, theme: 'dark' },
    revisions: { theme: 2, viewMode: 2 },
  };
  requests[2].resolve(Response.json(fresh));
  await settle();
  assertEquals(model.state.theme, 'dark');
  assertEquals(model.state.snapshot?.preferences.viewMode, 'list');
  assertEquals(JSON.parse(String(requests[3].init.body)), {
    preferences: { viewMode: 'list' },
    revisions: { viewMode: 2 },
  });
  const saved = {
    ...fresh,
    preferences: { ...fresh.preferences, viewMode: 'list' },
    revisions: { theme: 2, viewMode: 3 },
  };
  requests[3].resolve(Response.json(saved));
  await settle();
  assertEquals(model.state.snapshot, saved);
  model.refresh();
  bus.start();
  send(hello);
  send({
    type: 'changed',
    events: { preferences: { ids: ['viewMode'], aspects: [] } },
  });
  clock.tick(50);
  requests[4].resolve(Response.json(saved));
  await settle();
  assertEquals(requests.length, 6);
  api.advanceGeneration();
  model.reset();
  requests[5].resolve(Response.json(saved));
  await settle();
  assertEquals(model.state.snapshot, null);
  model.dispose();
  bus.stop();
});

function navigationEnvironment() {
  const entries: { hash: string; data: unknown }[] = [{
    hash: '#/albums',
    data: { unrelated: true },
  }];
  let index = 0;
  let listener: (() => void) | undefined;
  let requested = 0;
  const env: NavigationEnvironment = {
    location: {
      get hash() {
        return entries[index].hash;
      },
      pathname: '/music/',
      search: '?keep=1',
    },
    history: {
      get state() {
        return entries[index].data;
      },
      pushState(data, _unused, url) {
        assert(url && url.startsWith('/music/?keep=1#/'));
        entries.splice(++index, entries.length - index, {
          hash: url.slice(url.indexOf('#')),
          data,
        });
      },
      replaceState(data) {
        entries[index].data = data;
      },
      go(delta) {
        requested = delta;
      },
    },
    listen(changed) {
      listener = changed;
      return () => {
        listener = undefined;
      };
    },
  };
  return {
    env,
    get requested() {
      return requested;
    },
    traverse(delta: number) {
      index += delta;
      listener?.();
    },
  };
}

Deno.test('Web router: dirty Back and Forward roll back without overwriting entries or overlays', () => {
  const f = navigationEnvironment();
  let allow = true;
  const router = createRouter({
    environment: f.env,
    parse: (hash) => hash.slice(2),
    format: (route) => `#/${route}`,
    canLeave: () => allow,
  });
  router.start();
  router.navigate('radio');
  router.showOverlay('compact');
  allow = false;
  assert(!router.navigate('videos'));
  f.traverse(-1);
  assertEquals(f.requested, 1);
  assertEquals(router.state, { route: 'radio', overlay: 'compact' });
  f.traverse(1);
  assertEquals(f.env.location.hash, '#/radio');
  allow = true;
  f.traverse(-1);
  assertEquals(router.state.route, 'albums');
  allow = false;
  f.traverse(1);
  assertEquals(f.requested, -1);
  f.traverse(-1);
  assertEquals(f.env.location.hash, '#/albums');
  allow = true;
  f.traverse(1);
  assertEquals(router.state, { route: 'radio', overlay: 'compact' });
  router.stop();
  assert(!router.navigate('videos'));
});
