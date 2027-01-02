import { assert, assertEquals } from '@std/assert';
import { apiFixture, error } from './helpers/api.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createLibrary } from '../src/library.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createOutputs, createPlayer, type Outputs } from '../src/player.ts';
import { createPlayback, type Playback } from '../src/playback.ts';
import { browseFixture } from './helpers/browse.ts';
import { statusFixture } from './helpers/api-status.ts';
import { createScan } from '../src/scan.ts';
import { tagged } from './helpers/tagged.ts';
import type { Invalidation } from '../layers/melofon/events.ts';
import { createClientQueue } from '../src/clientqueue.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createUserService } from '../src/user.ts';
import { createPodcasts, type Podcasts } from '../src/podcasts.ts';
import { createNetwork } from '../src/lookups/net.ts';
import { apiIdentity } from '../layers/melofon/discovery.ts';
import { engineForTesting } from '../src/store/engine.ts';
import {
  closingEventsProcess,
  closingWait,
} from './helpers/events-closing-server.ts';
import { hangGuard } from './helpers/http.ts';

type Fixture = Awaited<ReturnType<typeof apiFixture>>;
interface Frame {
  type: string;
  version?: number;
  api?: { version: number; features: readonly string[] };
  heartbeatMs?: number;
  bootId?: string;
  events?: Record<string, Invalidation>;
}
function invalidation(ids: Invalidation['ids'], ...aspects: string[]) {
  return { ids, aspects };
}

for (const scenario of ['peer', 'sign-out', 'stop'] as const) {
  Deno.test(`events: closing lifecycle ${scenario} ends pending delivery without starving requests`, async () => {
    const server = await closingEventsProcess();
    const sockets: WebSocket[] = [];
    const closes: Promise<CloseEvent>[] = [];
    try {
      const count = scenario === 'stop' ? 3 : 1;
      for (let index = 0; index < count; index++) {
        const socket = new WebSocket(
          `${server.origin.replace('http:', 'ws:')}/api/v1/events`,
          {
            headers: {
              Authorization: `Bearer ${server.credential}`,
              Origin: server.origin,
            },
          },
        );
        sockets.push(socket);
        const hello = Promise.withResolvers<unknown>();
        socket.addEventListener('message', (event) => {
          const frame = JSON.parse(String(event.data));
          if (frame.type === 'hello') hello.resolve(frame);
        });
        closes.push(
          new Promise((resolve) =>
            socket.addEventListener('close', resolve, { once: true })
          ),
        );
        await closingWait(hello.promise);
      }
      const armed = await server.control(`arm?count=${count}`);
      assertEquals(armed.waiting, count, 'Actual send-time validation is held');
      await server.control('more');
      if (scenario === 'peer') {
        sockets[0].close(1000, 'peer_done');
      } else if (scenario === 'sign-out') {
        const response = await fetch(`${server.origin}/api/v1/session`, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${server.credential}`,
            Origin: server.origin,
          },
          signal: hangGuard(),
        });
        assertEquals(response.status, 204);
        await response.body?.cancel();
      } else {
        await server.control('stop');
      }
      const turn = await server.control('turn');
      assertEquals(
        turn.subscriptions,
        0,
        'Terminal socket cannot keep receiving changes',
      );
      assertEquals(turn.endings, 0);
      const ended = await closingWait(Promise.all(closes));
      assertEquals(
        ended.map((event) => event.code),
        Array(count).fill(
          scenario === 'peer' ? 1000 : scenario === 'sign-out' ? 4401 : 1001,
        ),
      );
      assert(ended.every((event) => event.wasClean));
      const validations = turn.validations;
      await server.control('more');
      const after = await server.control('turn');
      assertEquals(
        after.validations,
        validations,
        'No validation is rescheduled after terminal cleanup',
      );
      assertEquals(after.nativeCloses, count);
      assertEquals(
        after.deliveredCloses,
        count,
        'The real close callback still runs after cleanup',
      );
      if (scenario !== 'stop') {
        const response = await fetch(`${server.origin}/_/health`, {
          signal: hangGuard(),
        });
        assertEquals(response.status, 200);
        assert((await response.json()).ok);
      }
      await server.finish();
    } finally {
      await server.dispose();
      await closingWait(Promise.all(sockets.map(async (socket) => {
        if (socket.readyState < WebSocket.CLOSING) socket.close();
        if (socket.readyState !== WebSocket.CLOSED) {
          await new Promise<void>((resolve) =>
            socket.addEventListener('close', () => resolve(), { once: true })
          );
        }
      })));
    }
  });
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(condition: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    assert(Date.now() < deadline, 'events outcome timeout');
    await sleep(10);
  }
}
function connect(
  f: Fixture,
  credential: string,
  path = '/api/v1/events',
  origin: string | null = f.origin,
) {
  const headers = new Headers(
    credential.startsWith('melofon_session=')
      ? { Cookie: credential }
      : { Authorization: `Bearer ${credential}` },
  );
  if (origin !== null) headers.set('Origin', origin);
  const ws = new WebSocket(`${f.origin.replace('http:', 'ws:')}${path}`, {
    headers,
  });
  const frames: Frame[] = [];
  let ended: CloseEvent | undefined;
  ws.onmessage = (ev) => frames.push(JSON.parse(String(ev.data)));
  ws.onclose = (ev) => {
    ended = ev;
  };
  return {
    ws,
    frames,
    ended: () => ended,
    async hello(heartbeatMs = 25000) {
      await waitFor(() => frames.length > 0);
      const frame = frames.shift()!;
      assertEquals(frame.type, 'hello');
      assertEquals(frame.version, 1);
      assertEquals(frame.api, apiIdentity);
      assertEquals(frame.heartbeatMs, heartbeatMs);
      assert(/^[0-9a-f-]{36}$/.test(frame.bootId!));
      assertEquals(Object.keys(frame).sort(), [
        'api',
        'bootId',
        'heartbeatMs',
        'type',
        'version',
      ]);
      return frame;
    },
    async close() {
      if (ws.readyState < WebSocket.CLOSING) ws.close();
      await waitFor(() => ws.readyState === WebSocket.CLOSED);
    },
  };
}
function handshake(
  f: Fixture,
  headers: Record<string, string> = {},
  query = '',
) {
  return f.request(`/api/v1/events${query}`, {
    headers: {
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version': '13',
      ...headers,
    },
  });
}
async function member(
  f: Fixture,
  name: string,
  role: 'user' | 'admin' = 'user',
) {
  const created = await f.auth.users.create(f.admin.id, {
    username: name,
    password: 'password-member',
    role,
  });
  const login = await f.login('bearer', name, 'password-member');
  return { ...login, id: created.id };
}

async function assertShareInvalidation(
  f: Fixture,
  sockets: ReturnType<typeof connect>[],
  id: string,
) {
  const marker = crypto.randomUUID();
  f.notify.emit(['players'], { players: [marker] }, 'all');
  await waitFor(() =>
    sockets.every((socket) =>
      socket.frames.some((frame) => frame.events?.players?.ids.includes(marker))
    )
  );
  for (const [index, socket] of sockets.entries()) {
    const changes = socket.frames.flatMap((frame) =>
      frame.events?.shares ? [frame.events.shares] : []
    );
    assertEquals(changes, index < 2 ? [invalidation([id])] : []);
    socket.frames.length = 0;
  }
}

Deno.test('native share invalidations reach the owner and admins, including on admin edits and deletion', async () => {
  const f = await browseFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    await f.state.set('sharing.enabled', 'true');
    const owner = await f.login('bearer', 'listener', 'password-listener');
    const admin = await f.login('bearer');
    const other = await member(f, 'other');
    for (const { credential } of [owner, admin, other]) {
      const socket = connect(f, credential);
      sockets.push(socket);
      const hello = await socket.hello();
      assert(hello.api?.features.includes('shares'));
    }
    const shares = '/api/v1/shares';
    const response = await f.json(shares, 'POST', {
      kind: 'song',
      ids: [f.songs[0].id],
    }, owner.credential);
    assertEquals(response.status, 201, await response.clone().text());
    const { share } = await response.json();
    const path = `${shares}/${share.id}`;
    await assertShareInvalidation(f, sockets, share.id);
    const patched = await f.json(
      path,
      'PATCH',
      { description: 'Admin edit' },
      admin.credential,
    );
    assertEquals(patched.status, 200, await patched.clone().text());
    assertEquals((await patched.json()).share.description, 'Admin edit');
    await assertShareInvalidation(f, sockets, share.id);
    const deleted = await f.request(path, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.credential}` },
    });
    assertEquals(deleted.status, 204);
    await assertShareInvalidation(f, sockets, share.id);
  } finally {
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: proposal decisions invalidate proposal IDs for admins only', async () => {
  const f = await apiFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const [proposal] = await f.store.candidates.addCandidates([{
      entityType: 'album',
      entityId: 'album',
      kind: 'cover',
      source: 'local',
      confidence: null,
      imageHash: 'cover',
      imageExt: 'jpg',
      libraryId: null,
      origin: 'cover.jpg',
    }]);
    const admin = await f.login('bearer');
    const reader = await member(f, 'proposal-reader');
    sockets.push(connect(f, admin.credential), connect(f, reader.credential));
    await Promise.all(sockets.map((socket) => socket.hello()));
    const response = await f.json(
      `/api/v1/admin/proposals/${proposal.id}/reject`,
      'POST',
      {},
      admin.credential,
    );
    assertEquals(response.status, 200);
    assertEquals((await response.json()).proposal.state, 'rejected');
    const marker = 'proposal-review-complete';
    f.notify.emit(['players'], { players: [marker] }, 'all');
    await waitFor(() =>
      sockets.every((socket) =>
        socket.frames.some((frame) =>
          frame.events?.players?.ids.includes(marker)
        )
      )
    );
    assertEquals(
      sockets.map((socket) =>
        socket.frames.flatMap((frame) =>
          frame.events?.proposals ? [frame.events.proposals] : []
        )
      ),
      [[invalidation([proposal.id])], []],
    );
  } finally {
    await Promise.all(sockets.map((socket) => socket.close()));
    await f.close();
  }
});

async function catalogBarrier(
  f: Fixture,
  sockets: ReturnType<typeof connect>[],
  expected: boolean[],
  resource?:
    | { id: string; episodes: Invalidation['ids'] }
    | { collection: 'playlists' | 'radio-stations'; id: string },
) {
  const marker = crypto.randomUUID();
  f.notify.emit(['players'], { players: [marker] }, 'all');
  await waitFor(() =>
    sockets.every((socket) =>
      socket.frames.some((frame) => frame.events?.players?.ids.includes(marker))
    )
  );
  for (const [index, socket] of sockets.entries()) {
    const changes = socket.frames.flatMap((frame) =>
      frame.events?.libraries ? [frame.events.libraries] : []
    );
    assertEquals(changes.length > 0, expected[index]);
    for (const change of changes) {
      assertEquals(change, invalidation('*', 'catalog'));
    }
    const keys = [
      'libraries',
      'players',
      'settings',
      'playlists',
      'radio-stations',
    ];
    if (resource && 'collection' in resource) {
      const invalidations = socket.frames.flatMap((frame) => {
        const change = frame.events?.[resource.collection];
        return change ? [change] : [];
      });
      assertEquals(invalidations.length > 0, expected[index]);
      for (const change of invalidations) {
        assertEquals(change, invalidation([resource.id]));
      }
    } else if (resource) {
      keys.push('podcasts', 'podcast-episodes');
      assert(
        socket.frames.some((frame) =>
          frame.events?.podcasts?.ids.includes(resource.id)
        ),
      );
      const changes = socket.frames.flatMap((frame) =>
        frame.events?.['podcast-episodes']?.ids ?? []
      );
      assertEquals(
        new Set(changes),
        new Set(
          resource.episodes === '*' ? ['*'] : resource.episodes,
        ),
      );
    }
    assert(
      socket.frames.every((frame) =>
        Object.keys(frame.events ?? {}).every((key) => keys.includes(key))
      ),
    );
    socket.frames.length = 0;
  }
}

Deno.test('API events: native personal and bookmark writes reach only the owner account devices', async () => {
  const f = await browseFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const owner = (await f.login('bearer')).credential;
    const second = (await f.login('cookie')).credential;
    const other =
      (await f.login('cookie', 'listener', 'password-listener')).credential;
    sockets.push(connect(f, owner), connect(f, second), connect(f, other));
    await Promise.all(sockets.map((socket) => socket.hello()));
    const id = f.songs[0].id;
    const response = await f.json(`/api/v1/songs/${id}/star`, 'PUT', {}, owner);
    assertEquals(response.status, 200);
    await response.body?.cancel();
    const bookmark = await f.json(`/api/v1/me/bookmarks/${id}`, 'PUT', {
      positionMs: 5,
    }, owner);
    assertEquals(bookmark.status, 200);
    await bookmark.body?.cancel();
    const marker = crypto.randomUUID();
    f.notify.emit(['players'], { players: [marker] }, 'all');
    await waitFor(() =>
      sockets.every((socket) =>
        socket.frames.some((frame) =>
          frame.events?.players?.ids.includes(marker)
        )
      )
    );
    for (const [index, socket] of sockets.entries()) {
      for (const name of ['personal', 'bookmarks']) {
        assertEquals(
          socket.frames.flatMap((frame) =>
            frame.events?.[name] ? [frame.events[name]] : []
          ),
          index === 2 ? [] : [invalidation([id])],
        );
      }
    }
  } finally {
    await Promise.all(sockets.map((socket) => socket.close()));
    await f.close();
  }
});

async function catalogMutation(
  f: Fixture,
  operation: string,
  fields: Record<string, string> = {},
  username = 'admin',
) {
  const query = new URLSearchParams({
    u: username,
    p: username === 'admin' ? 'password-admin' : 'password-member',
    v: '1.16.1',
    c: 'catalog-events',
    f: 'json',
    ...fields,
  });
  const response = await f.request(`/rest/${operation}?${query}`);
  assertEquals(response.status, 200);
  return (await response.json())['subsonic-response'];
}

Deno.test('events: OpenSubsonic playlist mutations invalidate every authorized native reader across visibility transitions', async () => {
  const f = await apiFixture({
    allLayers: true,
    services: (f) =>
      Promise.resolve({
        library: createLibrary(f.store),
        playlists: createPlaylists(f.store, f.notify),
        user: createUserService(f.store, f.cfg),
      }),
  });
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const owner = await member(f, 'owner');
    const reader = await member(f, 'reader');
    const admin = await f.login('bearer');
    // The owner's second device observes mutations made through OpenSubsonic.
    const cookie = await f.login('cookie', 'owner', 'password-member');
    const credentials = [
      owner.credential,
      cookie.credential,
      reader.credential,
      admin.credential,
    ];
    for (const credential of credentials) {
      const socket = connect(f, credential);
      sockets.push(socket);
      await socket.hello();
    }
    for (const initiallyPublic of [false, true]) {
      const created = await catalogMutation(f, 'createPlaylist', {
        name: 'Initial',
        public: String(initiallyPublic),
      }, 'owner');
      assertEquals(created.status, 'ok');
      const id: string = created.playlist.id;
      await catalogBarrier(f, sockets, [true, true, initiallyPublic, true]);
      await assertPlaylistReaders(
        f,
        credentials,
        id,
        initiallyPublic,
        'Initial',
      );
      assertEquals(
        (await catalogMutation(f, 'updatePlaylist', {
          playlistId: id,
          name: 'Edited',
        }, 'owner')).status,
        'ok',
      );
      await catalogBarrier(f, sockets, [true, true, initiallyPublic, true]);
      await assertPlaylistReaders(
        f,
        credentials,
        id,
        initiallyPublic,
        'Edited',
      );
      // Both transition directions notify previous as well as current readers.
      for (const public_ of [!initiallyPublic, initiallyPublic]) {
        assertEquals(
          (await catalogMutation(f, 'createPlaylist', {
            playlistId: id,
            public: String(public_),
          }, 'owner')).status,
          'ok',
        );
        await catalogBarrier(f, sockets, [true, true, true, true]);
        await assertPlaylistReaders(f, credentials, id, public_, 'Edited');
      }
      assertEquals(
        (await catalogMutation(f, 'updatePlaylist', {
          playlistId: id,
          name: 'Denied',
        }, 'reader')).status,
        'failed',
      );
      assertEquals(
        (await catalogMutation(f, 'createPlaylist', {
          playlistId: id,
        }, 'reader')).status,
        'failed',
      );
      assertEquals(
        (await catalogMutation(f, 'deletePlaylist', { id }, 'reader')).status,
        'failed',
      );
      assertEquals(
        (await catalogMutation(f, 'deletePlaylist', {
          id: 'missing',
        }, 'owner')).status,
        'failed',
      );
      await catalogBarrier(f, sockets, [false, false, false, false]);
      // Admin deletes somebody else's private playlist; the owner still learns it.
      assertEquals(
        (await catalogMutation(f, 'deletePlaylist', { id }, 'admin')).status,
        'ok',
      );
      await catalogBarrier(f, sockets, [true, true, initiallyPublic, true]);
      for (const credential of credentials) {
        await error(
          await f.get(`/api/v1/playlists/${id}`, credential),
          404,
          'not_found',
        );
        const response = await f.get('/api/v1/playlists', credential);
        assertEquals(response.status, 200);
        assertEquals((await response.json()).playlists, []);
      }
    }
    // Owner and admin audiences project to the same catalog invalidation.
    const created = await catalogMutation(f, 'createPlaylist', {
      name: 'Admin private',
    });
    assertEquals(created.status, 'ok');
    await catalogBarrier(f, sockets, [false, false, false, true]);
    assertEquals(
      (await catalogMutation(f, 'deletePlaylist', {
        id: created.playlist.id,
      })).status,
      'ok',
    );
    await catalogBarrier(f, sockets, [false, false, false, true]);
  } finally {
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: native playlist writes invalidate only visible readers and preserve public-to-private notifications', async () => {
  const f = await apiFixture({
    services: (f) =>
      Promise.resolve({
        playlists: createPlaylists(f.store, f.notify),
      }),
  });
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const owner = (await member(f, 'owner')).credential;
    const reader = (await member(f, 'reader')).credential;
    const admin = (await f.login('bearer')).credential;
    for (const credential of [owner, reader, admin]) {
      const socket = connect(f, credential);
      sockets.push(socket);
      await socket.hello();
    }
    const created = await f.json('/api/v1/playlists', 'POST', {
      name: 'Private',
    }, owner);
    assertEquals(created.status, 201);
    const { playlist: { id } } = await created.json();
    const resource = { collection: 'playlists', id } as const;
    await catalogBarrier(f, sockets, [true, false, true], resource);
    const path = `/api/v1/playlists/${id}`;
    for (const isPublic of [true, false]) {
      const patched = await f.json(path, 'PATCH', { isPublic }, admin);
      assertEquals(patched.status, 200, await patched.text());
      await catalogBarrier(f, sockets, [true, true, true], resource);
    }
    await error(
      await f.json(path, 'PATCH', { name: 'Denied' }, reader),
      404,
      'not_found',
    );
    await catalogBarrier(f, sockets, [false, false, false], resource);
    const deleted = await f.request(path, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin}` },
    });
    assertEquals(deleted.status, 204);
    await catalogBarrier(f, sockets, [true, false, true], resource);
  } finally {
    await Promise.all(sockets.map((socket) => socket.close()));
    await f.close();
  }
});

Deno.test('events: native station writes invalidate all signed-in readers', async () => {
  const f = await apiFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const reader = (await member(f, 'reader')).credential;
    const admin = (await f.login('bearer')).credential;
    for (const credential of [reader, admin]) {
      const socket = connect(f, credential);
      sockets.push(socket);
      await socket.hello();
    }
    const root = '/api/v1/radio-stations';
    const created = await f.json(root, 'POST', {
      name: 'Station',
      streamUrl: 'http://station.home/live',
    }, reader);
    assertEquals(created.status, 201);
    const { radioStation: { id } } = await created.json();
    const resource = { collection: 'radio-stations', id } as const;
    await catalogBarrier(f, sockets, [true, true], resource);
    const updated = await f.json(`${root}/${id}`, 'PATCH', {
      name: 'Updated',
    }, reader);
    assertEquals(updated.status, 200, await updated.text());
    await catalogBarrier(f, sockets, [true, true], resource);
    await error(
      await f.json(`${root}/${id}`, 'PATCH', { streamUrl: '/invalid' }, reader),
      400,
      'invalid_field',
      'streamUrl',
    );
    await catalogBarrier(f, sockets, [false, false], resource);
    const deleted = await f.request(`${root}/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${reader}` },
    });
    assertEquals(deleted.status, 204);
    await catalogBarrier(f, sockets, [true, true], resource);
  } finally {
    await Promise.all(sockets.map((socket) => socket.close()));
    await f.close();
  }
});

async function assertPlaylistReaders(
  f: Fixture,
  credentials: string[],
  id: string,
  public_: boolean,
  name: string,
) {
  for (const [index, credential] of credentials.entries()) {
    const response = await f.get(`/api/v1/playlists/${id}`, credential);
    if (index === 2 && !public_) {
      await error(response, 404, 'not_found');
    } else {
      assertEquals(response.status, 200);
      const { playlist } = await response.json();
      assertEquals(
        [playlist.id, playlist.name, playlist.isPublic],
        [id, name, public_],
      );
    }
  }
}

Deno.test('events: image-free podcast lifecycle and OpenSubsonic radio deletion reach native socket consumers', async () => {
  const audio = await Deno.readFile(
    'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3',
  );
  let title = 'Initial feed';
  let feedStatus = 200;
  let audioStatus = 200;
  let gate: Promise<void> = Promise.resolve();
  let started = Promise.withResolvers<void>();
  let release = () => {};
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    async (request) => {
      if (new URL(request.url).pathname === '/feed') {
        return new Response(catalogFeed(title), { status: feedStatus });
      }
      started.resolve();
      await gate;
      return new Response(audio, {
        status: audioStatus,
        headers: { 'content-type': 'audio/mpeg' },
      });
    },
  );
  let podcasts: Podcasts | undefined;
  let f: Fixture | undefined;
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    f = await apiFixture({
      allLayers: true,
      services: async (f) => {
        podcasts = await createPodcasts({
          store: f.store,
          state: f.state,
          dataDir: f.dir,
          notify: f.notify,
          network: createNetwork({
            state: f.state,
            fixtures: {
              'catalog.test': `http://127.0.0.1:${server.addr.port}`,
            },
          }),
        });
        await f.state.set('podcasts.autoDownloadNewest', '0');
        await f.state.set('podcasts.requestsPerMinute', '600000');
        return {
          podcasts,
          library: createLibrary(f.store),
          user: createUserService(f.store, f.cfg),
        };
      },
    });
    const memberLogin = await member(f, 'reader');
    const cookie = await f.login('cookie', 'reader', 'password-member');
    const admin = await f.login('bearer');
    const credentials = [
      memberLogin.credential,
      cookie.credential,
      admin.credential,
    ];
    for (const credential of credentials) {
      const socket = connect(f, credential);
      sockets.push(socket);
      await socket.hello();
    }
    assertEquals(
      (await catalogMutation(f, 'createPodcastChannel', {
        url: 'https://catalog.test/feed',
      })).status,
      'ok',
    );
    const [channel] = await podcasts!.channels();
    await catalogBarrier(f, sockets, [true, true, true], {
      id: channel.id,
      episodes: '*',
    });
    for (const credential of credentials) {
      const response = await f.get(
        `/api/v1/podcasts/${channel.id}`,
        credential,
      );
      assertEquals(response.status, 200);
      assertEquals((await response.json()).podcast.title, title);
    }
    for (const failed of [false, true, false]) {
      title = 'Refreshed feed';
      feedStatus = failed ? 503 : 200;
      assertEquals((await catalogMutation(f, 'refreshPodcasts')).status, 'ok');
      await catalogBarrier(f, sockets, [true, true, true], {
        id: channel.id,
        episodes: '*',
      });
      for (const credential of credentials) {
        const response = await f.get(
          `/api/v1/podcasts/${channel.id}`,
          credential,
        );
        assertEquals(response.status, 200);
        const { podcast } = await response.json();
        assertEquals(
          [podcast.title, podcast.status],
          [title, failed ? 'error' : 'completed'],
        );
      }
    }
    const episodes = await podcasts!.episodes(channel.id);
    for (
      const [id, fails, hadCopy] of [
        [episodes[0].id, false, false],
        [episodes[0].id, true, true],
        [episodes[1].id, false, false],
      ] as const
    ) {
      const held = Promise.withResolvers<void>();
      gate = held.promise;
      release = () => held.resolve();
      started = Promise.withResolvers<void>();
      audioStatus = fails ? 503 : 200;
      assertEquals(
        (await catalogMutation(f, 'downloadPodcastEpisode', { id })).status,
        'ok',
      );
      await started.promise;
      await catalogBarrier(f, sockets, [true, true, true], {
        id: channel.id,
        episodes: [id],
      });
      await assertPodcastReaders(
        f,
        credentials,
        channel.id,
        id,
        'downloading',
        hadCopy,
      );
      assertEquals(
        (await catalogMutation(f, 'downloadPodcastEpisode', { id })).status,
        'ok',
      );
      await catalogBarrier(f, sockets, [false, false, false]);
      release();
      await podcasts!.idle();
      await catalogBarrier(f, sockets, [true, true, true], {
        id: channel.id,
        episodes: [id],
      });
      await assertPodcastReaders(
        f,
        credentials,
        channel.id,
        id,
        fails ? 'error' : 'completed',
        true,
      );
      assert((await podcasts!.episode(id))?.streamId);
    }
    await f.state.set('podcasts.keepEpisodes', '1');
    await podcasts!.idle();
    await catalogBarrier(f, sockets, [true, true, true], {
      id: channel.id,
      episodes: [episodes[1].id],
    });
    await assertPodcastReaders(
      f,
      credentials,
      channel.id,
      episodes[1].id,
      'deleted',
      false,
    );
    assertEquals(
      (await catalogMutation(f, 'deletePodcastEpisode', {
        id: episodes[0].id,
      })).status,
      'ok',
    );
    await catalogBarrier(f, sockets, [true, true, true], {
      id: channel.id,
      episodes: [episodes[0].id],
    });
    await assertPodcastReaders(
      f,
      credentials,
      channel.id,
      episodes[0].id,
      'deleted',
      false,
    );
    assertEquals(
      (await catalogMutation(f, 'deletePodcastChannel', {
        id: channel.id,
      })).status,
      'ok',
    );
    await catalogBarrier(f, sockets, [true, true, true], {
      id: channel.id,
      episodes: episodes.map(({ id }) => id),
    });
    for (const credential of credentials) {
      const response = await f.get('/api/v1/podcasts', credential);
      assertEquals(response.status, 200);
      assertEquals((await response.json()).podcasts, []);
      await error(
        await f.get(`/api/v1/podcasts/${channel.id}/episodes`, credential),
        404,
        'not_found',
      );
    }
    assertEquals(
      (await catalogMutation(f, 'createInternetRadioStation', {
        name: 'Station',
        streamUrl: 'https://radio.test/live',
      })).status,
      'ok',
    );
    await catalogBarrier(f, sockets, [true, true, true]);
    const [station] = await f.store.radio.list();
    assertEquals(
      (await catalogMutation(f, 'deleteInternetRadioStation', {
        id: station.id,
      }, 'reader')).status,
      'failed',
    );
    assertEquals(
      (await catalogMutation(f, 'deletePodcastEpisode', {
        id: 'missing',
      })).status,
      'failed',
    );
    await catalogBarrier(f, sockets, [false, false, false]);
    assertEquals(
      (await catalogMutation(f, 'deleteInternetRadioStation', {
        id: station.id,
      })).status,
      'ok',
    );
    await catalogBarrier(f, sockets, [true, true, true]);
    for (const credential of credentials) {
      const response = await f.get('/api/v1/radio-stations', credential);
      assertEquals(response.status, 200);
      assertEquals((await response.json()).radioStations, []);
      await error(
        await f.get(`/api/v1/radio-stations/${station.id}`, credential),
        404,
        'not_found',
      );
    }
  } finally {
    release();
    for (const socket of sockets) await socket.close();
    await podcasts?.close();
    await f?.close();
    await server.shutdown();
  }
});

async function assertPodcastReaders(
  f: Fixture,
  credentials: string[],
  channelId: string,
  episodeId: string,
  status: string,
  playable: boolean,
) {
  for (const credential of credentials) {
    const response = await f.get(
      `/api/v1/podcasts/${channelId}/episodes`,
      credential,
    );
    assertEquals(response.status, 200);
    const { episodes } = await response.json();
    const episode = episodes.find((row: { id: string }) =>
      row.id === episodeId
    );
    assertEquals([episode?.status, episode?.streamUrl], [
      status,
      playable ? `/api/v1/podcast-episodes/${episodeId}/stream` : null,
    ]);
  }
}

function catalogFeed(title: string) {
  const items = [1, 2].map((n) =>
    `<item><guid>${n}</guid><title>Episode ${n}</title><pubDate>${
      new Date(Date.UTC(2026, 9, n)).toUTCString()
    }</pubDate><enclosure url="https://catalog.test/${n}.mp3" type="audio/mpeg"/></item>`
  ).join('');
  return `<rss version="2.0"><channel><title>${title}</title>${items}</channel></rss>`;
}

Deno.test('events: cookie/Bearer hello, forced mount, no replay and stable process boot id', async () => {
  const f = await statusFixture(true);
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const cookie = await f.login();
    const bearer = await f.login('bearer');
    for (
      const [credential, path, origin] of [
        [cookie.credential, '/api/v1/events', f.origin],
        [bearer.credential, '/api/v1/events', null],
        [cookie.credential, '/_melofon/api/v1/events', f.origin],
      ] as const
    ) {
      const socket = connect(f, credential, path, origin);
      sockets.push(socket);
      const hello = await socket.hello();
      assertEquals(hello.bootId, f.notify!.bootId);
      const status = await f.get('/api/v1/server', credential);
      assertEquals(status.status, 200);
      const { server } = await status.json();
      assertEquals(server.api, hello.api);
      assert(hello.api?.features.includes('songs-batch'));
      assert(hello.api?.features.includes('queue-move-relative'));
      assertEquals(server.songsBatchMaxIds, 200);
      f.notify.emit(
        ['update', 'database', 'pairing', 'spotify', 'lastfm'],
        undefined,
        'all',
      );
      f.notify!.emit(
        ['settings'],
        { settings: ['only-key-no-value'] },
        'admins',
      );
      await waitFor(() => socket.frames.length > 0);
      assertEquals(socket.frames.shift(), {
        type: 'changed',
        events: { settings: invalidation(['only-key-no-value']) },
      });
      await socket.close();
    }
    f.notify!.emit(['settings'], { settings: ['not-replayed'] }, 'admins');
    const reconnect = connect(f, cookie.credential);
    sockets.push(reconnect);
    await reconnect.hello();
    await sleep(80);
    assertEquals(reconnect.frames, []);
  } finally {
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: regular cookie/Bearer clients receive committed library invalidation then refetch native changes', async () => {
  const f = await browseFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const song = f.songs.find((s) => s.title === 'Tagged Song')!;
    const path = `/api/v1/songs/${song.id}`;
    const logins = [];
    for (const mode of ['cookie', 'bearer'] as const) {
      logins.push(await f.login(mode, 'listener', 'password-listener'));
    }
    // Both logins precede both sockets, so the account's session invalidation
    // cannot appear ahead of the first catalog change.
    const clients = [];
    for (const { credential } of logins) {
      const socket = connect(f, credential);
      sockets.push(socket);
      await socket.hello();
      const response = await f.get(path, credential);
      assertEquals(response.status, 200);
      const etag = response.headers.get('etag')!;
      await response.body?.cancel();
      clients.push({ credential, socket, etag });
    }
    const scan = createScan(f.store, undefined, {
      notify: f.notify,
      state: f.state,
    });
    await tagged(song.path, {
      TIT2: 'Published title',
      TALB: 'Album',
      TPE1: 'Shared Artist',
      TPOS: '1/2',
    });
    await scan.run({ mode: 'full' });
    for (const client of clients) {
      await waitFor(() =>
        client.socket.frames.some((frame) => frame.events?.libraries)
      );
      assert(
        !client.socket.frames.some((frame) =>
          frame.events?.scans ||
          frame.events?.libraries?.aspects.includes('configuration')
        ),
      );
      const response = await f.get(path, client.credential, {
        'If-None-Match': client.etag,
      });
      assertEquals(response.status, 200);
      assert(response.headers.get('etag') !== client.etag);
      assertEquals((await response.json()).song.title, 'Published title');
      assertEquals(client.socket.frames.shift(), {
        type: 'changed',
        events: { libraries: invalidation('*', 'catalog') },
      });
      client.socket.frames.length = 0;
    }
    const libraries = createLibraries(f.store, { notify: f.notify });
    const library = (await libraries.list()).find((l) => l.name === 'Music')!;
    await libraries.update(library.id, { name: 'Public source rename' });
    for (const client of clients) {
      await waitFor(() =>
        client.socket.frames.some((frame) => frame.events?.libraries)
      );
      assertEquals(
        client.socket.frames.find((frame) => frame.events?.libraries)?.events
          ?.libraries,
        invalidation('*', 'catalog'),
      );
      assert(
        !client.socket.frames.some((frame) =>
          frame.events?.scans ||
          frame.events?.libraries?.aspects.includes('configuration')
        ),
      );
      const response = await f.get('/api/v1/libraries', client.credential);
      assertEquals(response.status, 200);
      assertEquals(
        (await response.json()).libraries.find((l: { id: string }) =>
          l.id === library.id
        ).name,
        'Public source rename',
      );
    }
  } finally {
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: authentication and Origin reject before 101; plain authenticated GET requires upgrade', async () => {
  const f = await apiFixture();
  try {
    const cookie = await f.login();
    const bearer = await f.login('bearer');
    await error(
      await handshake(f, { Origin: f.origin }),
      401,
      'unauthenticated',
    );
    await error(
      await handshake(
        f,
        { Origin: f.origin },
        `?token=${bearer.credential}&key=${bearer.credential}`,
      ),
      401,
      'unauthenticated',
    );
    await error(
      await handshake(f, { Cookie: cookie.credential }),
      403,
      'origin',
    );
    const credentials: Record<string, string>[] = [
      { Cookie: cookie.credential },
      { Authorization: `Bearer ${bearer.credential}` },
    ];
    for (const origin of ['null', 'http://foreign.home', `${f.origin}1`]) {
      for (const auth of credentials) {
        await error(
          await handshake(f, { ...auth, Origin: origin }),
          403,
          'origin',
        );
      }
    }
    await error(
      await handshake(f, {
        Origin: f.origin,
        Cookie: cookie.credential,
        Authorization: 'Bearer bad',
      }),
      401,
      'unauthenticated',
    );
    await error(
      await f.get('/api/v1/events', bearer.credential),
      426,
      'upgrade_required',
    );
  } finally {
    await f.close();
  }
});

Deno.test('events: saved queue invalidations reach only the owner, even when another account is an admin', async () => {
  const f = await apiFixture({
    services: (f) =>
      Promise.resolve({
        clientQueue: createClientQueue(f.store, f.notify),
      }),
  });
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const admin = await f.login('bearer');
    const owner = await member(f, 'alice');
    const a = connect(f, owner.credential);
    const b = connect(f, admin.credential);
    sockets.push(a, b);
    await Promise.all(sockets.map((socket) => socket.hello()));
    const path = '/api/v1/me/queue';
    const response = await f.json(path, 'PUT', {
      songIds: [],
      expectedVersion: 0,
    }, owner.credential);
    assertEquals(response.status, 200);
    assertEquals(await response.json(), { queue: null, version: 1 });
    await error(
      await f.json(
        path,
        'PUT',
        { songIds: [], expectedVersion: 0 },
        owner.credential,
      ),
      409,
      'queue_conflict',
    );
    // Both sockets must observe a subsequent public invalidation before we
    // assert what they saw. This checks order rather than absence over time.
    f.notify.emit(['players'], undefined, 'all');
    await waitFor(() =>
      sockets.every((s) => s.frames.some((frame) => frame.events?.players))
    );
    assertEquals(
      a.frames.flatMap((frame) => frame.events?.['saved-queue'] ?? []),
      [invalidation('*')],
    );
    assertEquals(
      b.frames.flatMap((frame) => frame.events?.['saved-queue'] ?? []),
      [],
    );
  } finally {
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: current admin role, per-user profile/session audience and household events', async () => {
  const f = await apiFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const admin = await f.login('bearer');
    const a = await member(f, 'alice');
    const b = await member(f, 'bob');
    const otherAdmin = await member(f, 'second-admin', 'admin');
    const sa = connect(f, a.credential), sb = connect(f, b.credential);
    const sc = connect(f, admin.credential),
      sd = connect(f, otherAdmin.credential);
    sockets.push(sa, sb, sc, sd);
    for (const socket of sockets) await socket.hello();
    const updated = await f.json('/api/v1/me', 'PATCH', {
      displayName: 'Alice Updated',
    }, a.credential);
    assertEquals(updated.status, 200);
    await updated.json();
    await waitFor(() => sa.frames.length > 0 && sc.frames.length > 0);
    assertEquals(sa.frames.shift(), {
      type: 'changed',
      events: { me: invalidation([a.id]) },
    });
    assertEquals(sc.frames.shift(), {
      type: 'changed',
      events: { users: invalidation([a.id]) },
    });
    const device = await f.login('bearer', 'alice', 'password-member');
    await waitFor(() => sa.frames.length > 0);
    assertEquals(sa.frames.shift(), {
      type: 'changed',
      events: { sessions: invalidation([device.body.me.session.id]) },
    });
    const settings = await f.json('/api/v1/admin/settings', 'PATCH', {
      changes: [
        { key: 'auth.sessionIdleDays', value: 2, revision: 0 },
      ],
    }, admin.credential);
    assertEquals(settings.status, 200);
    await settings.json();
    await waitFor(() =>
      sc.frames.some((frame) => frame.events?.settings !== undefined)
    );
    assert(
      sc.frames.some((frame) =>
        JSON.stringify(frame) ===
          JSON.stringify({
            type: 'changed',
            events: { settings: invalidation(['auth.sessionIdleDays']) },
          })
      ),
    );
    await f.auth.users.setRole(f.admin.id, otherAdmin.id, 'user');
    await sleep(80);
    assertEquals(sb.frames, []); // Neither Alice's private ids nor admin changes.
    assertEquals(sa.frames, []); // No other user's profile/session ids.
    for (const socket of [sc, sd]) {
      assert(
        !socket.frames.some((frame) =>
          frame.events?.me?.ids.includes(a.id) ||
          frame.events?.sessions?.ids.includes(device.body.me.session.id)
        ),
      );
    }
    for (const socket of sockets) socket.frames.length = 0;
    f.notify!.emit(['hats', 'settings', 'libraries', 'scan', 'users'], {
      users: ['admin-only'],
    }, 'admins');
    f.notify!.emit(['player', 'queue', 'outputs'], undefined, 'all');
    // Unscoped private events must fail closed, even for admins.
    // @ts-expect-error A producer cannot omit the required audience.
    f.notify!.emit(['me', 'sessions'], {
      me: ['private'],
      sessions: ['private'],
    });
    await sleep(120);
    for (const socket of [sa, sb, sd]) {
      assertEquals(socket.frames, [{
        type: 'changed',
        events: {
          players: invalidation('*', 'state'),
          queue: invalidation('*'),
          speakers: invalidation('*'),
        },
      }]);
    }
    assertEquals(sc.frames, [{
      type: 'changed',
      events: {
        players: invalidation('*', 'state'),
        queue: invalidation('*'),
        speakers: invalidation('*'),
        hats: invalidation('*'),
        settings: invalidation('*'),
        libraries: invalidation('*', 'configuration'),
        scans: invalidation('*'),
        users: invalidation(['admin-only']),
      },
    }]);
  } finally {
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: held demotion publishes fresh permissions before a waiting touch can finish', async () => {
  const f = await apiFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  const engine = engineForTesting(f.store), original = engine.exclusive;
  const commitHeld = Promise.withResolvers<void>();
  const commitRelease = Promise.withResolvers<void>();
  const touchHeld = Promise.withResolvers<void>();
  const touchRelease = Promise.withResolvers<void>();
  let demotion: Promise<unknown> = Promise.resolve();
  try {
    const admin = await member(f, 'held-admin', 'admin');
    const socket = connect(f, admin.credential);
    sockets.push(socket);
    await socket.hello();
    engine.exclusive = (fn) =>
      original((q) =>
        fn({
          ...q,
          async run(sql) {
            if (sql === 'COMMIT') {
              commitHeld.resolve();
              await commitRelease.promise;
            }
            if (sql.startsWith('UPDATE sessions SET last_used_at')) {
              touchHeld.resolve();
              await touchRelease.promise;
            }
            await q.run(sql);
          },
        })
      );
    demotion = f.auth.users.setRole(f.admin.id, admin.id, 'user');
    await commitHeld.promise;
    const duringHold = connect(f, admin.credential);
    sockets.push(duringHold);
    await duringHold.hello();
    f.advance(60000);
    assertEquals(
      (await f.auth.sessions.authenticate(admin.credential))?.user.role,
      'admin',
    );
    await f.auth.users.noteAccess(admin.id);
    f.notify.emit(['users'], { users: ['before-commit'] }, 'admins');
    await waitFor(() =>
      socket.frames.some((frame) =>
        frame.events?.users?.ids.includes('before-commit')
      )
    );
    socket.frames.length = 0;
    commitRelease.resolve();
    await demotion;
    await touchHeld.promise;
    assertEquals(
      (await f.auth.sessions.authenticate(admin.credential, { touch: false }))
        ?.user.role,
      'user',
    );
    f.notify.emit(['users'], { users: ['after-commit'] }, 'admins');
    f.notify.emit(['players'], { players: ['held-touch-marker'] }, 'all');
    await waitFor(() =>
      socket.frames.some((frame) =>
        frame.events?.players?.ids.includes('held-touch-marker')
      )
    );
    assertEquals(socket.ended(), undefined);
    assertEquals(
      socket.frames.flatMap((frame) =>
        frame.events?.users ? [frame.events.users] : []
      ),
      [],
    );
    touchRelease.resolve();
    await original(async () => {});
    assertEquals(
      (await f.auth.sessions.authenticate(admin.credential, { touch: false }))
        ?.user.role,
      'user',
    );
  } finally {
    commitRelease.resolve();
    touchRelease.resolve();
    await demotion;
    engine.exclusive = original;
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: committed security endings refuse the next request while touches still wait', async () => {
  for (
    const kind of ['sign-out', 'everywhere', 'password', 'delete'] as const
  ) {
    const f = await apiFixture();
    const engine = engineForTesting(f.store), original = engine.exclusive;
    const held = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const touchHeld = Promise.withResolvers<void>(),
      touchRelease = Promise.withResolvers<void>();
    let socket: ReturnType<typeof connect> | undefined;
    let change: Promise<unknown> = Promise.resolve();
    try {
      const user = await member(f, `ending-${kind}`);
      socket = connect(f, user.credential);
      await socket.hello();
      const sessionId =
        (await f.auth.sessions.authenticate(user.credential))!.sessionId;
      engine.exclusive = (fn) =>
        original((q) =>
          fn({
            ...q,
            async run(sql) {
              if (sql === 'COMMIT') {
                held.resolve();
                await release.promise;
              }
              if (sql.startsWith('UPDATE sessions SET last_used_at')) {
                touchHeld.resolve();
                await touchRelease.promise;
              }
              await q.run(sql);
            },
          })
        );
      change = kind === 'sign-out'
        ? f.auth.sessions.revokeOwn(user.id, sessionId)
        : kind === 'everywhere'
        ? f.auth.sessions.revokeAll(user.id, user.id)
        : kind === 'password'
        ? f.auth.users.setPassword(f.admin.id, user.id, {
          new: 'replacement-password',
        })
        : f.auth.users.delete(f.admin.id, user.id);
      await held.promise;
      f.advance(60000);
      assert((await f.auth.sessions.authenticate(user.credential)) !== null);
      await f.auth.users.noteAccess(user.id);
      release.resolve();
      await change;
      await touchHeld.promise;
      await waitFor(() => socket!.ended() !== undefined);
      assertEquals(socket.ended()!.code, 4401);
      assertEquals(await f.auth.sessions.authenticate(user.credential), null);
      const response = await f.get('/api/v1/me', user.credential);
      assertEquals(response.status, 401);
      await response.body?.cancel();
      touchRelease.resolve();
      await original(async () => {});
      assertEquals(await f.auth.sessions.authenticate(user.credential), null);
    } finally {
      release.resolve();
      touchRelease.resolve();
      await change;
      engine.exclusive = original;
      await socket?.close();
      await f.close();
    }
  }
});

Deno.test('events: household queue, player and speaker changes reach cookie/Bearer members and admins', async () => {
  let playback!: Playback;
  let outputs!: Outputs;
  const f = await apiFixture({
    services: async (f) => {
      const libraries = createLibraries(f.store);
      await libraries.add(
        'Music',
        await Deno.realPath('tests/fixtures/library'),
      );
      await scanLibrary(f.store);
      const library = createLibrary(f.store);
      playback = createPlayback({
        player: createPlayer(),
        nowPlaying: createNowPlaying(f.store),
        library,
        cfg: f.cfg,
        notify: f.notify,
      });
      outputs = createOutputs({ notify: f.notify });
      return { libraries, library, playback, outputs };
    },
  });
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const admin = await f.login('bearer');
    const a = await member(f, 'listener');
    const cookie = await f.login('cookie', 'listener', 'password-member');
    for (
      const credential of [admin.credential, a.credential, cookie.credential]
    ) {
      const socket = connect(f, credential);
      sockets.push(socket);
      await socket.hello();
    }
    const songs = await createLibrary(f.store).listSongs({
      size: 1,
      offset: 0,
    });
    assertEquals(songs.length, 1);
    playback.queueAdd(songs, { play: true });
    assertEquals(playback.queueView().items[0].reference, {
      kind: 'song',
      id: songs[0].id,
    });
    assertEquals(playback.playerView().state, 'play');
    for (const socket of sockets) {
      await waitFor(() => socket.frames.some((frame) => frame.events?.queue));
      assertEquals(socket.frames.shift(), {
        type: 'changed',
        events: {
          queue: invalidation('*'),
          players: invalidation('*', 'state'),
          'now-playing': invalidation('*'),
        },
      });
    }
    outputs.register({
      id: 'speaker',
      name: 'Household',
      type: 'AirPlay',
      selected: true,
      volume: 100,
    });
    outputs.update('speaker', { volume: 42 });
    assertEquals(outputs.get('speaker')?.volume, 42);
    for (const socket of sockets) {
      await waitFor(() =>
        socket.frames.some((frame) => frame.events?.speakers)
      );
      assertEquals(socket.frames.shift(), {
        type: 'changed',
        events: {
          speakers: invalidation('*'),
          players: invalidation(['1'], 'volume'),
        },
      });
    }
  } finally {
    for (const socket of sockets) await socket.close();
    playback?.close();
    await f.close();
  }
});

Deno.test('events: core audience overrides names and same-name ids stay separate during send-time demotion', async () => {
  let hold: Promise<void> | undefined;
  let waiting = 0;
  const f = await apiFixture({
    services: (f) =>
      Promise.resolve({
        sessions: {
          ...f.auth.sessions,
          async authenticate(
            ...args: Parameters<typeof f.auth.sessions.authenticate>
          ) {
            if (args[1]?.touch === false && hold) {
              waiting++;
              await hold;
            }
            return f.auth.sessions.authenticate(...args);
          },
        },
      }),
  });
  const sockets: ReturnType<typeof connect>[] = [];
  let release = () => {};
  try {
    const admin = await f.login('bearer');
    const a = await member(f, 'demoted-listener', 'admin');
    const b = await member(f, 'ordinary-listener');
    const sa = connect(f, a.credential), sb = connect(f, b.credential);
    sockets.push(sa, sb);
    for (const socket of sockets) await socket.hello();
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.notify.emit(['options'], { options: ['admin-only'] }, 'admins');
    await waitFor(() => waiting === 2);
    f.notify.emit(['player'], { player: ['public'] }, 'all');
    f.notify.emit(['plugins'], { plugins: ['private-a'] }, { userId: a.id });
    f.notify.emit(['plugins'], { plugins: ['private-b'] }, { userId: b.id });
    // The name cannot add a restriction that core did not mark.
    f.notify.emit(['settings'], { settings: ['public-setting'] }, 'all');
    const demoted = await f.json(`/api/v1/admin/users/${a.id}`, 'PATCH', {
      role: 'user',
    }, admin.credential);
    assertEquals(demoted.status, 200);
    await demoted.body?.cancel();
    hold = undefined;
    release();
    for (const socket of sockets) await waitFor(() => socket.frames.length > 0);
    assertEquals(sa.frames.shift(), {
      type: 'changed',
      events: {
        players: invalidation(['public'], 'state'),
        plugins: invalidation(['private-a']),
        settings: invalidation(['public-setting']),
        me: invalidation([a.id]),
      },
    });
    assertEquals(sb.frames.shift(), {
      type: 'changed',
      events: {
        players: invalidation(['public'], 'state'),
        plugins: invalidation(['private-b']),
        settings: invalidation(['public-setting']),
      },
    });
    // With an admin still signed in, the two authorized buckets merge ids.
    const sc = connect(f, admin.credential);
    sockets.push(sc);
    await sc.hello();
    f.notify.emit(['queue'], { queue: ['public', 'duplicate'] }, 'all');
    f.notify.emit(['queue'], { queue: ['restricted', 'duplicate'] }, 'admins');
    await waitFor(() => sc.frames.length > 0);
    assertEquals(sc.frames.shift(), {
      type: 'changed',
      events: { queue: invalidation(['public', 'duplicate', 'restricted']) },
    });
    for (const socket of [sa, sb]) {
      await waitFor(() => socket.frames.length > 0);
      assertEquals(socket.frames.shift(), {
        type: 'changed',
        events: { queue: invalidation(['public', 'duplicate']) },
      });
    }
  } finally {
    hold = undefined;
    release();
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: ten synchronous changes merge, duplicate ids deduplicate, >100 collapses and empty collection dominates', async () => {
  const f = await apiFixture();
  const login = await f.login('bearer');
  const socket = connect(f, login.credential);
  try {
    await socket.hello();
    for (let i = 0; i < 10; i++) {
      f.notify!.emit(
        ['settings'],
        { settings: [`key-${i}`, 'duplicate'] },
        'admins',
      );
    }
    await waitFor(() => socket.frames.length > 0);
    await sleep(80);
    assertEquals(socket.frames, [{
      type: 'changed',
      events: {
        settings: invalidation([
          'key-0',
          'duplicate',
          ...Array.from({ length: 9 }, (_, i) => `key-${i + 1}`),
        ]),
      },
    }]);
    socket.frames.length = 0;
    for (let i = 0; i < 101; i++) {
      f.notify!.emit(['users'], { users: [`id-${i}`] }, 'admins');
    }
    f.notify!.emit(['libraries'], { libraries: ['narrow'] }, 'admins');
    f.notify!.emit(['libraries'], undefined, 'admins');
    f.notify!.emit(['libraries'], { libraries: ['later'] }, 'admins');
    await waitFor(() => socket.frames.length > 0);
    assertEquals(socket.frames.shift(), {
      type: 'changed',
      events: {
        users: invalidation('*'),
        libraries: invalidation('*', 'configuration'),
      },
    });
  } finally {
    await socket.close();
    await f.close();
  }
});

Deno.test('events: revoke, password change and sign-out-everywhere close exact sessions with 4401 within one second', async () => {
  const f = await apiFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const admin = await f.login('bearer');
    const unaffected = connect(f, admin.credential);
    sockets.push(unaffected);
    await unaffected.hello();
    for (const operation of ['revoke', 'password', 'everywhere']) {
      const user = await member(f, operation);
      const device = await f.login('bearer', operation, 'password-member');
      const socket = connect(f, user.credential),
        second = connect(f, device.credential);
      sockets.push(socket, second);
      await socket.hello();
      await second.hello();
      const start = Date.now();
      const response = operation === 'revoke'
        ? await f.json(
          `/api/v1/me/sessions/${user.body.me.session.id}`,
          'DELETE',
          undefined,
          device.credential,
        )
        : operation === 'password'
        ? await f.json('/api/v1/me/password', 'PUT', {
          current: 'password-member',
          new: 'replacement-password',
        }, device.credential)
        : await f.json(
          '/api/v1/me/sessions',
          'DELETE',
          undefined,
          device.credential,
        );
      assertEquals(response.status, operation === 'password' ? 200 : 204);
      await response.body?.cancel();
      await waitFor(() => socket.ended() !== undefined, 1000);
      assert(Date.now() - start < 1100);
      assertEquals(socket.ended()!.code, 4401);
      assertEquals(socket.ended()!.reason, 'signed_out');
      if (operation === 'revoke') {
        assertEquals(second.ws.readyState, WebSocket.OPEN);
      } else {
        await waitFor(() => second.ended() !== undefined, 1000);
        assertEquals(second.ended()!.code, 4401);
      }
    }
    assertEquals(unaffected.ws.readyState, WebSocket.OPEN);
  } finally {
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: deleting an account closes its socket and invalidates admin user lists', async () => {
  const f = await apiFixture();
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const admin = await f.login('bearer');
    const reader = await member(f, 'deleted');
    const peer = await member(f, 'peer');
    const adminSocket = connect(f, admin.credential);
    const readerSocket = connect(f, reader.credential);
    const peerSocket = connect(f, peer.credential);
    sockets.push(adminSocket, readerSocket, peerSocket);
    for (const socket of sockets) await socket.hello();
    const id = reader.body.me.id;
    const response = await f.json(
      `/api/v1/admin/users/${id}`,
      'DELETE',
      undefined,
      admin.credential,
    );
    assertEquals(response.status, 204);
    await waitFor(() =>
      readerSocket.ended() !== undefined &&
      adminSocket.frames.some((frame) => frame.events?.users)
    );
    assertEquals(readerSocket.ended()!.code, 4401);
    assertEquals(readerSocket.ended()!.reason, 'signed_out');
    assertEquals(
      adminSocket.frames.find((frame) => frame.events?.users)!.events!.users,
      invalidation([id]),
    );
    assertEquals(peerSocket.ws.readyState, WebSocket.OPEN);
    assert(!peerSocket.frames.some((frame) => frame.events?.users));
  } finally {
    for (const socket of sockets) await socket.close();
    await f.close();
  }
});

Deno.test('events: default 25s ping rechecks without activity; idle session closes and lastUsedAt stays at connect', async () => {
  const f = await apiFixture();
  const login = await f.login('bearer');
  f.advance(120000);
  const socket = connect(f, login.credential);
  try {
    await socket.hello();
    const before = await f.auth.sessions.list(f.admin.id);
    assertEquals(before[0].lastUsedAt, new Date(f.now()).toISOString());
    f.advance(120000);
    await waitFor(
      () => socket.frames.some((frame) => frame.type === 'ping'),
      27000,
    );
    assertEquals(socket.frames.find((frame) => frame.type === 'ping'), {
      type: 'ping',
    });
    assertEquals(
      (await f.auth.sessions.list(f.admin.id))[0].lastUsedAt,
      before[0].lastUsedAt,
    );
    await f.state.set('auth.sessionIdleDays', '0.001');
    // This emits a change and therefore triggers a no-touch session recheck.
    await waitFor(() => socket.ended() !== undefined, 1000);
    assertEquals(socket.ended()!.code, 4401);
    assertEquals(socket.ended()!.reason, 'signed_out');
  } finally {
    await socket.close();
    await f.close();
  }
});

Deno.test('events: one in-flight validation merges changes, rechecks a demotion and cannot delay sign-out', async () => {
  let hold: Promise<void> | undefined;
  let waiting = 0;
  let validations = 0;
  const f = await apiFixture({
    services: (f) =>
      Promise.resolve({
        sessions: {
          ...f.auth.sessions,
          async authenticate(
            ...args: Parameters<typeof f.auth.sessions.authenticate>
          ) {
            if (args[1]?.touch === false && hold) {
              waiting++;
              await hold;
            }
            validations++;
            return f.auth.sessions.authenticate(...args);
          },
        },
      }),
  });
  const other = await member(f, 'pending-admin', 'admin');
  const socket = connect(f, other.credential);
  let release = () => {};
  try {
    await socket.hello();
    const before = validations;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.notify.emit(['settings'], { settings: ['first'] }, 'admins');
    await waitFor(() => waiting > 0);
    const playlists = createPlaylists(f.store, f.notify);
    const own = await playlists.create(
      'pending-admin',
      'Private during demotion',
      [],
      false,
    );
    await playlists.create('admin', 'Admin-only before demotion', []);
    for (let i = 0; i < 1000; i++) {
      f.notify.emit(['settings'], { settings: [`key-${i}`] }, 'admins');
    }
    await f.auth.users.setRole(f.admin.id, other.id, 'user');
    assertEquals(waiting, 1);
    hold = undefined;
    release();
    await waitFor(() => socket.frames.length > 0);
    // Current role excludes the pending admin-only settings/users; the
    // owner's private playlist and profile invalidations still arrive.
    assertEquals(socket.frames.shift(), {
      type: 'changed',
      events: {
        libraries: invalidation('*', 'catalog'),
        me: invalidation([other.id]),
        playlists: invalidation([own.id]),
      },
    });
    assertEquals(validations, before + 1);

    waiting = 0;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.notify.emit(['me'], { me: [other.id] }, { userId: other.id });
    await waitFor(() => waiting > 0);
    await f.auth.sessions.revoke(f.admin.id, other.body.me.session.id);
    await waitFor(() => socket.ended() !== undefined, 1000);
    assertEquals(socket.ended()!.code, 4401);
    hold = undefined;
    release();
    await sleep(80);
    assertEquals(socket.frames, []);
  } finally {
    hold = undefined;
    release();
    await socket.close();
    await f.close();
  }
});

Deno.test('events: heartbeat detects a missing session without an ended signal', async () => {
  const f = await apiFixture();
  await f.state.set('melofon.eventsHeartbeatMs', '1000');
  const login = await f.login('bearer');
  const socket = connect(f, login.credential);
  try {
    await socket.hello(1000);
    // Deliberately bypass the core ended signal to exercise the backstop.
    await f.store.sessions.revoke(f.admin.id, login.body.me.session.id);
    await waitFor(() => socket.ended() !== undefined, 1600);
    assertEquals(socket.ended()!.code, 4401);
    assertEquals(socket.ended()!.reason, 'signed_out');
    assertEquals(socket.frames, []);
  } finally {
    await socket.close();
    await f.close();
  }
});

Deno.test('events: closing the real socket unsubscribes both core listeners', async () => {
  let changes = 0;
  let endings = 0;
  const f = await apiFixture({
    services: (f) =>
      Promise.resolve({
        notify: {
          ...f.notify,
          subscribe(
            fn: Parameters<NonNullable<typeof f.notify>['subscribe']>[0],
          ) {
            changes++;
            const unsub = f.notify!.subscribe(fn);
            let active = true;
            return () => {
              if (active) {
                active = false;
                changes--;
                unsub();
              }
            };
          },
        },
        sessions: {
          ...f.auth.sessions,
          onSessionsEnded(
            fn: Parameters<typeof f.auth.sessions.onSessionsEnded>[0],
          ) {
            endings++;
            const unsub = f.auth.sessions.onSessionsEnded(fn);
            let active = true;
            return () => {
              if (active) {
                active = false;
                endings--;
                unsub();
              }
            };
          },
        },
      }),
  });
  const login = await f.login('bearer');
  const socket = connect(f, login.credential);
  try {
    await socket.hello();
    assertEquals([changes, endings], [1, 1]);
    await socket.close();
    await waitFor(() => changes === 0 && endings === 0);
    f.notify.emit(['settings'], { settings: ['after-close'] }, 'admins');
    await f.auth.sessions.revoke(f.admin.id, login.body.me.session.id);
    assertEquals(socket.frames, []);
  } finally {
    await socket.close();
    await f.close();
  }
});
