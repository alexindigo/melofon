// The whole server, while the folder with the music doesn't answer.
import { assert, assertEquals } from '@std/assert';
import { startServer } from '../src/server.ts';
import { createTestHttp } from './helpers/http.ts';
import { pictured } from './helpers/pictured.ts';
import { reservePorts } from './helpers/ports.ts';

const PASSWORD = 'hanging-password';
const SONGS = 30;
const CALLS = ['stat', 'lstat', 'realPath', 'open'] as const;

/** Every call to a file below `folder` hangs from `hang` until `release`. */
function hangingFolder(folder: string) {
  const native = { ...Deno }, order: string[] = [];
  let gate: PromiseWithResolvers<void> | undefined;
  let now = 0, most = 0;
  const wait = async (name: string, path: string | URL) => {
    if (!`${path}`.startsWith(folder)) return;
    order.push(`${name} ${path}`);
    if (!gate) return;
    most = Math.max(most, ++now);
    await gate.promise.finally(() => now--);
  };
  for (const name of CALLS) {
    // deno-lint-ignore no-explicit-any
    (Deno as any)[name] = async (path: string, ...rest: unknown[]) => {
      await wait(name, path);
      // deno-lint-ignore no-explicit-any
      return await (native as any)[name](path, ...rest);
    };
  }
  Deno.readDir = async function* (path) {
    await wait('readDir', path);
    yield* native.readDir(path);
  };
  return {
    order,
    hanging: () => now,
    most: () => most,
    hang() {
      gate = Promise.withResolvers<void>();
      now = most = 0;
    },
    release: () => gate?.resolve(),
    restore() {
      for (const name of [...CALLS, 'readDir'] as const) {
        Object.assign(Deno, { [name]: native[name] });
      }
    },
  };
}

async function household(
  test: (h: {
    disk: ReturnType<typeof hangingFolder>;
    songs: string[];
    /** The status of the answer. */
    ask(path: string, init?: RequestInit): Promise<number>;
    signIn(): Promise<number>;
    until(check: () => boolean, what: string): Promise<unknown>;
    // deno-lint-ignore no-explicit-any
    read(path: string): Promise<any>;
    send(path: string, method: string, body?: unknown): Promise<Response>;
    /** Stops the server and gives its exit code. */
    stop(): Promise<number | undefined>;
    start(): Promise<unknown>;
  }) => Promise<void>,
) {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-hanging-' }),
  );
  using reserved = reservePorts(1);
  const [port] = reserved.ports;
  for (let i = 0; i < SONGS; i++) {
    await pictured(`${root}/music/Album ${i}/song.mp3`, undefined, {
      TIT2: `Song ${i}`,
      TALB: `Album ${i}`,
      TPE1: 'Artist',
    });
  }
  const disk = hangingFolder(`${root}/music`);
  reserved.release();
  let exitCode: number | undefined;
  const start = () =>
    startServer({
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'hanging-secret',
        MELOFON_USER: 'admin',
        MELOFON_PASSWORD: PASSWORD,
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
      exit: (code) => exitCode = code,
    });
  let server = await start();
  const origin = `http://melofon.home:${port}`, http = createTestHttp(origin);
  let key = '';
  const call = (path: string, init: RequestInit = {}) =>
    http.request(`${origin}${path}`, {
      ...init,
      headers: {
        Origin: origin,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...init.headers,
      },
    });
  const post = (body: unknown) => ({
    method: 'POST',
    body: JSON.stringify(body),
  });
  const session = () =>
    call(
      '/api/v1/session',
      post({ username: 'admin', password: PASSWORD, use: 'bearer' }),
    );
  try {
    await http.ready();
    key = (await (await session()).json()).key;
    const library = { name: 'M', path: `${root}/music` };
    await (await call('/api/v1/admin/libraries', post(library))).body?.cancel();
    let songs: string[] = [];
    await http.until(async () => {
      const list = await (await call('/api/v1/songs?limit=100')).json();
      songs = list.songs.map(({ id }: { id: string }) => id);
      const { scan } = await (await call('/api/v1/admin/scans/current')).json();
      return songs.length === SONGS && !scan.isScanning;
    }, 'the scan');
    await test({
      disk,
      songs,
      async ask(path, init) {
        const response = await call(path, init);
        await response.body?.cancel();
        return response.status;
      },
      signIn: async () => {
        const response = await session();
        await response.body?.cancel();
        return response.status;
      },
      until: (check, what) => http.until(() => Promise.resolve(check()), what),
      read: async (path) => await (await call(`/api/v1${path}`)).json(),
      send: (path, method, body) =>
        call(`/api/v1${path}`, {
          method,
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      async stop() {
        await server.shutdown();
        return exitCode;
      },
      async start() {
        server = await start();
        await http.ready();
      },
    });
  } finally {
    disk.release();
    await server.shutdown();
    disk.restore();
    await Deno.remove(root, { recursive: true });
  }
}
const REST = `u=admin&p=${PASSWORD}&v=1.16.1&c=test&f=json`;
type Household = Parameters<Parameters<typeof household>[0]>[0];
/** What needs no file: the database, a write in it, and a new session. */
async function othersGoOn({ ask, signIn, songs }: Household) {
  assertEquals(await ask('/_/health'), 200);
  assertEquals(await signIn(), 201);
  assertEquals(await ask(`/rest/getAlbumList2?type=newest&${REST}`), 200);
  assertEquals(
    await ask(`/api/v1/songs/${songs[1]}/star`, { method: 'PUT' }),
    200,
  );
}

Deno.test('while the lyrics of a song hang, everything else goes on', async () => {
  await household(async (h) => {
    h.disk.hang();
    // The pictures of the scan may still be looked at, too.
    const lyrics = h.ask(`/api/v1/songs/${h.songs[0]}/lyrics`);
    await h.until(() => h.disk.hanging() > 0, 'a file hangs');
    await othersGoOn(h);
    h.disk.release();
    assertEquals(await lyrics, 200);
  });
});

Deno.test('100 requests for files leave room for everything else', async () => {
  await household(async (h) => {
    h.disk.hang();
    const paths = h.songs.flatMap((id) => [
      `/api/v1/songs/${id}/lyrics`,
      `/api/v1/songs/${id}/download`,
      `/api/v1/artwork/song:${id}`,
      `/api/v1/songs/${id}`,
    ]).slice(0, 100);
    const answers = paths.map((path) => h.ask(path));
    await h.until(() => h.disk.hanging() === 8, 'all places are taken');
    await othersGoOn(h);
    assertEquals(h.disk.most(), 8);
    h.disk.release();
    assertEquals(new Set(await Promise.all(answers)), new Set([200]));
  });
});

Deno.test('no file is opened before its path was resolved', async () => {
  await household(async ({ disk, songs, ask }) => {
    disk.order.length = 0;
    for (const path of ['lyrics', 'download']) {
      assertEquals(await ask(`/api/v1/songs/${songs[2]}/${path}`), 200);
    }
    const opened = disk.order.filter((call) => call.startsWith('open '));
    assert(opened.length >= 2);
    for (const call of opened) {
      const at = disk.order.indexOf(call);
      assert(
        disk.order.lastIndexOf(call.replace('open', 'realPath'), at) >= 0,
        call,
      );
    }
  });
});

const WAITING: Record<string, (h: Household) => Promise<unknown>> = {
  'a list and its covers': ({ ask }) =>
    ask('/api/v1/albums?limit=50').then(() => ask('/api/v1/songs?limit=50')),
  'a cover': ({ ask, songs }) => ask(`/api/v1/artwork/song:${songs[3]}`),
  'a player': ({ send, songs }) =>
    send('/players/1/queue/items', 'POST', {
      clear: true,
      startPlaying: true,
      references: [{ kind: 'song', id: songs[4] }],
    }),
  'a scan': ({ send }) => send('/admin/scans', 'POST', { mode: 'full' }),
  'an upload': async ({ ask, read }) => {
    const { libraries: [{ id }] } = await read('/admin/libraries');
    return await ask(`/api/v1/admin/libraries/${id}/files?path=New/new.mp3`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(1000),
    });
  },
};

for (const [what, wait] of Object.entries(WAITING)) {
  Deno.test(`a stop while ${what} hangs: exit code 0, every answered change is stored`, async () => {
    await household(async (h) => {
      h.disk.hang();
      const waiting = wait(h).catch(() => {});
      await h.until(() => h.disk.hanging() > 0, 'a file hangs');
      const changes = [
        h.send(`/songs/${h.songs[5]}/star`, 'PUT'),
        h.send('/players/1/volume', 'PUT', { volume: 37 }),
        h.send('/players/1', 'PATCH', { crossfadeMs: 2500 }),
        h.send('/playlists', 'POST', { name: 'Kept' }),
      ];
      for (const change of changes) {
        const answer = await change, text = await answer.text();
        assert(answer.ok, `${answer.status} ${text}`);
      }
      assertEquals(await h.stop(), 0);
      await waiting;
      const begun = h.disk.order.length;
      h.disk.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assertEquals(h.disk.order.slice(begun), []);
      await h.start();
      const { song } = await h.read(`/songs/${h.songs[5]}`);
      assert(song.personal.isStarred);
      const { player } = await h.read('/players/1');
      assertEquals([player.volume, player.crossfadeMs], [37, 2500]);
      const { playlists } = await h.read('/playlists');
      assert(playlists.some(({ name }: { name: string }) => name === 'Kept'));
    });
  });
}
