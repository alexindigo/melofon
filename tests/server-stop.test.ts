// A server that is told to stop cancels work in progress, instead of waiting
// for something that only a later part of the shutdown would cancel. Each case
// holds its dependency and never releases it.
import { assert, assertEquals } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { createPortMapping } from '../src/binds.ts';
import { createHlsCache } from '../src/hls-cache.ts';
import { createListenManager } from '../src/listen-manager.ts';
import { abortable } from '../src/net-address.ts';
import { createReleaseSet } from '../src/releases.ts';
import { openStore } from '../src/store/index.ts';
import { withinRunningTime } from './helpers/http.ts';
import { httpRadio } from './helpers/http-radio.ts';
import { reservePorts } from './helpers/ports.ts';
import { serverProcess } from './helpers/server-process.ts';

async function until(ready: () => boolean | Promise<boolean>) {
  while (!await ready()) await new Promise((done) => setTimeout(done, 10));
}

/** A host that accepts every connection and answers none. */
function silentHost() {
  return httpRadio(
    (_request, gone) =>
      new Promise((done) =>
        gone.addEventListener('abort', () => done({}), { once: true })
      ),
    { requireMetadata: false },
  );
}

async function stopWhile(
  hold: (
    server: ReturnType<typeof serverProcess>,
    host: ReturnType<typeof silentHost>,
  ) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'server-stop-' });
  const host = silentHost();
  const server = serverProcess(dir);
  try {
    await server.signIn();
    await hold(server, host);
    await server.stops();
  } finally {
    await server.kill();
    await host.close();
    await Deno.remove(dir, { recursive: true });
  }
}
/** The stop drops every connection, so a held request has no answer. */
const dropped = (request: Promise<Response>) =>
  void request.then((response) => response.body?.cancel()).catch(() => {});

Deno.test('stopping cancels a queue addition that waits for a radio station', async () => {
  await stopWhile(async (server, host) => {
    await server.set('radio.resolveTimeoutSeconds', 600);
    await server.set('net.streamOpenTimeoutSeconds', 600);
    dropped(
      fetch(
        `${server.own}/api/queue/items/add?uris=${
          encodeURIComponent(`${host.origin}/live`)
        }`,
        { method: 'POST' },
      ),
    );
    await until(() => host.requests.length > 0);
  });
});

Deno.test('stopping cancels a podcast that waits for its feed, and the change behind it', async () => {
  await stopWhile(async (server, host) => {
    await server.set('podcasts.requestTimeoutSeconds', 600);
    await server.set('lookups.requestTimeoutSeconds', 600);
    dropped(
      server.api('/podcasts', 'POST', { feedUrl: `${host.origin}/feed` }),
    );
    await until(() => host.requests.length > 0);
    const { podcasts } = await (await server.api('/podcasts')).json();
    assertEquals(podcasts.length, 1);
    dropped(server.api(`/podcasts/${podcasts[0].id}`, 'DELETE'));
    // Answered after the deletion was sent, on a server that holds both.
    assert(await server.healthy());
  });
});

Deno.test('stopping ends a request whose body never arrives completely', async () => {
  let connection: Deno.TcpConn | undefined;
  try {
    await stopWhile(async (server) => {
      connection = await Deno.connect({
        hostname: 'melofon.home',
        port: server.port,
      });
      await connection.write(new TextEncoder().encode(
        `POST /api/v1/session HTTP/1.1\r\nHost: melofon.home:${server.port}\r\n` +
          'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{"user',
      ));
      assert(await server.healthy());
    });
  } finally {
    connection?.close();
  }
});

Deno.test('stopping cancels an HLS request that waits for the video timing', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'server-stop-hls-' });
  await Deno.writeTextFile(`${dir}/video`, 'video');
  const reading = Promise.withResolvers<void>();
  const cache = createHlsCache(
    () => Promise.resolve(null),
    () => Promise.resolve({ width: 160, height: 90 }),
    {
      probeTiming: (_path, signal) =>
        new Promise((_done, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
          reading.resolve();
        }),
    },
  );
  using ports = reservePorts(1);
  const listens = createListenManager({
    core: await pathfinder({
      roots: ['tests/fixtures/held-response/'],
      app: {
        response: async () =>
          Response.json(await cache.hls(`${dir}/video`, `${dir}/hls`)),
      },
    }),
    layers: () => [],
    mapping: createPortMapping({}),
    defaultPort: ports.ports[0],
    hostname: '0.0.0.0',
  });
  // Same owners, order and cancellation as server.ts.
  const releases = createReleaseSet();
  releases.add('media', cache.close, 40, () => void cache.close());
  releases.add('listeners', listens.shutdown, 0, listens.cancel);
  try {
    ports.release();
    await listens.ensure([ports.ports[0]]);
    // Not the test host's name: /_/ answers only callers on loopback.
    dropped(fetch(`http://127.0.0.1:${ports.ports[0]}/_/`));
    await reading.promise;
    releases.cancel();
    const report = await withinRunningTime(
      20_000,
      (signal) => abortable(releases.release(), signal),
    );
    assertEquals(report, { released: ['listeners', 'media'], failed: [] });
  } finally {
    await cache.close();
    await listens.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a server answers while a podcast feed that is due does not, and a stop cancels it', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'server-stop-startup-' });
  const host = silentHost();
  const store = await openStore(dir);
  await store.podcasts.add(`${host.origin}/feed`);
  await store.state.set('podcasts.requestTimeoutSeconds', '600');
  await store.state.set('lookups.requestTimeoutSeconds', '600');
  await store.close();
  const server = serverProcess(dir);
  try {
    await server.signIn();
    await until(() => host.requests.length > 0);
    const { podcasts } = await (await server.api('/podcasts')).json();
    assertEquals(podcasts.length, 1);
    assertEquals(podcasts[0].lastRefreshedAtMs, null);
    const output = await server.stops();
    assert(!output.includes('podcast_failed'), output);
  } finally {
    await server.kill();
    await host.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** In a process of its own: the fixture owns the server's signals. */
async function consumer(file: string) {
  const child = await new Deno.Command(Deno.execPath(), {
    args: [
      'test',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=manual',
      '--allow-all',
      `tests/fixtures/${file}`,
    ],
    stdout: 'piped',
    stderr: 'piped',
    signal: AbortSignal.timeout(300_000),
  }).output();
  assertEquals(
    child.code,
    0,
    new TextDecoder().decode(child.stdout) +
      new TextDecoder().decode(child.stderr),
  );
}

Deno.test('stopping interrupts a startup that scans or restores playback', () =>
  consumer('startup-stop-consumer.ts'));

Deno.test('stopping keeps a rename and a queue change whose save is in progress', () =>
  consumer('shutdown-saves-consumer.ts'));

Deno.test('stopping during a tag fix leaves the file and its proposal in agreement', () =>
  consumer('shutdown-tag-fix-consumer.ts'));
