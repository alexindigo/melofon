import { assert, assertEquals } from '@std/assert';
import { startServer } from '../../src/server.ts';
import { scanLibrary } from '../../src/scan.ts';
import { openStore } from '../../src/store/index.ts';
import { reservePorts } from './ports.ts';
import { tagged } from './tagged.ts';
import { waitForBrowser } from './browser-wait.ts';

const password = 'stored-password';
export const situations = [
  'away for one scan',
  'startup scan running',
  'library unavailable',
] as const;
type Situation = typeof situations[number];
// HTTP tests inspect several protocol-specific payloads.
// deno-lint-ignore no-explicit-any
type Payload = any;

export async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10000;
  while (!await condition()) {
    assert(Date.now() < deadline, 'stored-song outcome timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function boot(dir: string, held = false) {
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  ports.release();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  if (!held) release.resolve();
  const server = await startServer({
    exit() {},
    env: {
      MELOFON_DATA: `${dir}/data`,
      MELOFON_SECRET: 'stored',
      MELOFON_USER: 'admin',
      MELOFON_PASSWORD: password,
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_LISTEN_owntone: `${own},${ws}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    async openStore(...args) {
      const store = await openStore(...args);
      const replace = store.catalog.replaceCatalog;
      store.catalog.replaceCatalog = async (...args) => {
        entered.resolve();
        await release.promise;
        return replace(...args);
      };
      return store;
    },
  });
  const origin = `http://melofon.home:${port}`;
  const tokens = new Map<string, string>();
  async function raw(
    method: string,
    path: string,
    body?: unknown,
    user = 'admin',
  ) {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Origin: origin,
        ...(tokens.has(user)
          ? { Authorization: `Bearer ${tokens.get(user)}` }
          : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) as Payload : null,
    };
  }
  async function api(
    method: string,
    path: string,
    body?: unknown,
    user = 'admin',
  ) {
    const response = await raw(method, path, body, user);
    assert(
      response.status < 400,
      JSON.stringify({ method, path, ...response }),
    );
    return response.body;
  }
  async function login(user: string) {
    const { key } = await api('POST', '/session', {
      username: user,
      password,
      use: 'bearer',
      deviceName: `stored-${user}`,
    }, user);
    tokens.set(user, key);
  }
  await login('admin');
  async function idle() {
    await until(async () => {
      const { scan } = await api('GET', '/admin/scans/current');
      return !scan.isScanning && !scan.queued;
    });
  }
  async function scan() {
    const before =
      (await api('GET', '/admin/scans/current')).scan.lastScanEndedAtMs;
    await api('POST', '/admin/scans', { mode: 'full' });
    await until(async () =>
      (await api('GET', '/admin/scans/current')).scan.lastScanEndedAtMs !==
        before
    );
    await idle();
  }
  async function rest(
    user: string,
    op: string,
    pairs: string[][] = [],
    status = 200,
  ) {
    const params = new URLSearchParams([
      ['u', user],
      ['p', password],
      ['v', '1.16.1'],
      ['c', `stored-${user}`],
      ['f', 'json'],
      ...pairs,
    ]);
    const response = await fetch(`${origin}/rest/${op}?${params}`);
    assertEquals(response.status, status);
    return (await response.json())['subsonic-response'] as Payload;
  }
  async function observe(user: string) {
    const socket = new WebSocket(
      `${origin.replace('http:', 'ws:')}/api/v1/events`,
      {
        headers: {
          Origin: origin,
          Authorization: `Bearer ${tokens.get(user)}`,
        },
      },
    );
    const frames: Payload[] = [];
    socket.onmessage = (event) => frames.push(JSON.parse(String(event.data)));
    await until(() => frames.some((frame) => frame.type === 'hello'));
    return {
      frames,
      async close() {
        socket.close();
        await until(() => socket.readyState === WebSocket.CLOSED);
      },
    };
  }
  return {
    server,
    raw,
    api,
    rest,
    login,
    idle,
    scan,
    observe,
    entered: entered.promise,
    release: release.resolve,
  };
}

export async function waitForStoredPublication(
  fixture: {
    entered: Promise<void>;
    release(): void;
    server: { shutdown(): Promise<void> };
  },
  wait: (pending: Promise<void>) => Promise<void> = (pending) =>
    waitForBrowser('startup-scan catalog publication', pending),
) {
  try {
    await wait(fixture.entered);
  } catch (error) {
    fixture.release();
    try {
      await fixture.server.shutdown();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Startup publication and cleanup failed',
      );
    }
    throw error;
  }
}

export async function storedSongs() {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'stored-' }),
  );
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  await Deno.mkdir(`${dir}/data`);
  for (const title of ['a', 'hidden', 'b', 'new']) {
    await tagged(`${root}/${title}.mp3`, {
      TIT2: title,
      TPE1: 'Artist',
      TALB: 'Album',
    });
  }
  const seed = await openStore(`${dir}/data`);
  await seed.catalog.addLibrary({ id: 'music', name: 'Music', path: root });
  await scanLibrary(seed);
  const id = Object.fromEntries(
    (await seed.catalog.scanFilesSnapshot()).map((
      song,
    ) => [song.title!, song.id]),
  );
  await seed.close();
  let s = await boot(dir);
  await s.idle();
  for (const username of ['bob', 'other']) {
    await s.api('POST', '/admin/users', { username, password, role: 'user' });
    await s.login(username);
  }
  return {
    id,
    get s() {
      return s;
    },
    async hide(situation: Situation) {
      if (situation === 'library unavailable') {
        await Deno.rename(root, `${dir}/off`);
        await s.scan();
      } else {
        await Deno.rename(`${root}/hidden.mp3`, `${dir}/hidden.mp3`);
        await s.scan();
        if (situation === 'startup scan running') {
          await s.server.shutdown();
          await Deno.rename(`${dir}/hidden.mp3`, `${root}/hidden.mp3`);
          s = await boot(dir, true);
          await waitForStoredPublication(s);
          for (const user of ['bob', 'other']) await s.login(user);
        }
      }
    },
    async restore(situation: Situation) {
      if (situation === 'startup scan running') {
        s.release();
        await s.idle();
      } else {
        await Deno.rename(
          situation === 'library unavailable'
            ? `${dir}/off`
            : `${dir}/hidden.mp3`,
          situation === 'library unavailable' ? root : `${root}/hidden.mp3`,
        );
        await s.scan();
      }
    },
    async [Symbol.asyncDispose]() {
      s.release();
      await s.server.shutdown();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
