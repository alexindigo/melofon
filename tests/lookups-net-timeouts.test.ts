import { assert, assertEquals, assertRejects } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import {
  type AddressOutcomes,
  attemptAddresses,
  createLookupNetwork,
  preConnectFailure,
  requestFirstReachable,
} from '../src/lookups/net.ts';
import { createDeadline } from '../src/body-idle.ts';
import { pinnedRequest } from '../src/net-transport.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { createState } from '../src/state.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createLibrary } from '../src/library.ts';
import { createArtwork } from '../src/artwork.ts';
import { seedFirstUser } from '../src/users.ts';
import { createUserService } from '../src/user.ts';
import { loadLayers } from '../src/layers.ts';
import { facade } from '../src/facade.ts';
import { eventually, lookupPlugin } from './helpers/lookup.ts';
import { pictured } from './helpers/pictured.ts';

// Real TCP: accepting without sending headers, and sending headers without a
// complete body, exercise different native fetch phases (no mocked timers).
function fixture(
  handler: (conn: Deno.TcpConn, path: string, hit: number) => Promise<void>,
  hostname = '127.0.0.1',
  port = 0,
) {
  const listener = Deno.listen({ hostname, port });
  const connections = new Set<Deno.TcpConn>();
  const tasks: Promise<void>[] = [];
  const hits: { path: string; at: number }[] = [];
  let closing = false;
  const accept = (async () => {
    try {
      for await (const conn of listener) {
        connections.add(conn);
        tasks.push((async () => {
          try {
            const buf = new Uint8Array(8192);
            const n = await conn.read(buf);
            if (n === null) return;
            const path =
              new TextDecoder().decode(buf.subarray(0, n)).split(' ')[1];
            hits.push({ path, at: performance.now() });
            await handler(conn, path, hits.length);
          } catch (error) {
            if (
              !closing && !(error instanceof Deno.errors.BrokenPipe) &&
              !(error instanceof Deno.errors.ConnectionReset)
            ) throw error;
          } finally {
            connections.delete(conn);
            try {
              conn.close();
            } catch { /* Already closed during cleanup. */ }
          }
        })());
      }
    } catch (error) {
      if (!closing) throw error;
    }
  })();
  return {
    origin: `http://127.0.0.1:${(listener.addr as Deno.NetAddr).port}`,
    port: (listener.addr as Deno.NetAddr).port,
    hits,
    async close() {
      closing = true;
      listener.close();
      for (const conn of connections) conn.close();
      await accept;
      await Promise.all(tasks);
    },
  };
}
async function write(conn: Deno.TcpConn, value: string | Uint8Array) {
  const bytes = typeof value === 'string'
    ? new TextEncoder().encode(value)
    : value;
  for (let offset = 0; offset < bytes.length;) {
    offset += await conn.write(bytes.subarray(offset));
  }
}
async function stall(conn: Deno.TcpConn) {
  while (
    await conn.read(new Uint8Array(1024)) !== null
  ) { /* Until client abort. */ }
}
async function answer(
  conn: Deno.TcpConn,
  bytes = new TextEncoder().encode('ok'),
  type = 'text/plain',
) {
  await write(
    conn,
    `HTTP/1.1 200 OK\r\nContent-Length: ${bytes.length}\r\nContent-Type: ${type}\r\nConnection: close\r\n\r\n`,
  );
  await write(conn, bytes);
}
const authority = (ratePerMinute = 600000) => ({
  plugin: 'fixture',
  hosts: ['fixture.test'],
  ratePerMinute,
  signal: new AbortController().signal,
});
const limits = { timeoutMs: 1500, maxBytes: 10000 };
async function networkCase(
  handler: Parameters<typeof fixture>[0],
  run: (s: {
    state: ReturnType<typeof createState>;
    network: ReturnType<typeof createLookupNetwork>;
    server: Awaited<ReturnType<typeof fixture>>;
    dir: string;
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  const store = await openStore(`${dir}/data`);
  const state = createState(store);
  const server = await fixture(handler);
  const network = createLookupNetwork({
    fixtures: { 'fixture.test': server.origin },
    state,
  });
  try {
    await state.set('lookups.requestTimeoutSeconds', '0.2');
    await state.set('lookups.bodyIdleSeconds', '0.05');
    await state.set('lookups.requestAttempts', '2');
    await run({ state, network, server, dir });
  } finally {
    await server.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test('response timeout bounds accepted connections without headers and exhausts exactly the configured attempts', async () => {
  await networkCase(stall, async ({ network, server }) => {
    const start = performance.now();
    await assertRejects(
      () => network.fetch(authority(), 'https://fixture.test/', {}, limits),
      Error,
      'response timed out',
    );
    assertEquals(server.hits.length, 2);
    assert(
      performance.now() - start < 1000,
      'Must finish before the 1500ms whole-call budget',
    );
  });
});
Deno.test('body idle timeout bounds stalled bodies and discards partial bytes before retry', async () => {
  await networkCase(async (conn, _path, hit) => {
    if (hit === 2) return await answer(conn);
    await write(conn, 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nx');
    await stall(conn);
  }, async ({ network, server }) => {
    const result = await network.fetch(
      authority(),
      'https://fixture.test/',
      {},
      limits,
    );
    assertEquals(await result.text(), 'ok');
    assertEquals(server.hits.length, 2);
  });
});
Deno.test('body idle deadline resets on progress rather than limiting total download time', async () => {
  await networkCase(async (conn) => {
    await write(conn, 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n');
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await write(conn, 'x');
    }
  }, async ({ network, state, server }) => {
    await state.set('lookups.bodyIdleSeconds', '0.1');
    const result = await network.fetch(
      authority(),
      'https://fixture.test/',
      {},
      limits,
    );
    assertEquals(await result.text(), 'xxxxx');
    assertEquals(server.hits.length, 1);
  });
});
Deno.test('redirected requests get their own idle deadline and exhaust stalled-body attempts before the job budget', async () => {
  await networkCase(async (conn, path) => {
    if (path === '/') {
      return await write(
        conn,
        'HTTP/1.1 302 Found\r\nLocation: /body\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
    }
    await write(conn, 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nx');
    await stall(conn);
  }, async ({ network, server }) => {
    const start = performance.now();
    await assertRejects(
      () => network.fetch(authority(), 'https://fixture.test/', {}, limits),
      Error,
      'body idle timed out',
    );
    assertEquals(server.hits.map((h) => h.path), ['/', '/body', '/body']);
    assert(performance.now() - start < 1000);
  });
});
Deno.test('retries and redirect hops respect rate spacing; headers deadline excludes the rate wait', async () => {
  await networkCase(async (conn, path, hit) => {
    if (hit === 1) return await stall(conn);
    if (path === '/') {
      return await write(
        conn,
        'HTTP/1.1 302 Found\r\nLocation: /end\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
    }
    await answer(conn);
  }, async ({ network, server }) => {
    const result = await network.fetch(
      authority(300),
      'https://fixture.test/',
      {},
      limits,
    );
    assertEquals(await result.text(), 'ok');
    assertEquals(server.hits.map((h) => h.path), ['/', '/', '/end']);
    for (let i = 1; i < server.hits.length; i++) {
      assert(server.hits[i].at - server.hits[i - 1].at >= 175);
    }
  });
});
Deno.test('network-owned settings declare defaults, validate, persist and change subsequent requests live', async () => {
  await networkCase(async (conn) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await answer(conn);
  }, async ({ network, state, server }) => {
    // Defaults are tested in the runner fixture before any values are set.
    await state.set('lookups.requestTimeoutSeconds', '0.05');
    await assertRejects(() => state.set('lookups.requestAttempts', '0'));
    await assertRejects(() => state.set('lookups.requestAttempts', '1.5'));
    await assertRejects(() => state.set('lookups.requestTimeoutSeconds', '0'));
    await assertRejects(() => state.set('lookups.bodyIdleSeconds', '-1'));
    await state.set('lookups.requestAttempts', '1');
    await assertRejects(
      () => network.fetch(authority(), 'https://fixture.test/', {}, limits),
      Error,
      'response timed out',
    );
    await state.set('lookups.requestTimeoutSeconds', '0.3');
    assertEquals(
      await (await network.fetch(
        authority(),
        'https://fixture.test/',
        {},
        limits,
      )).text(),
      'ok',
    );
    assertEquals(server.hits.length, 2);
    assertEquals(await state.get('lookups.requestTimeoutSeconds'), '0.3');
    assertEquals(await state.getTyped('lookups.requestAttempts'), 1);
  });
});
Deno.test('outer cancellation and whole-call budget stop retries, including rate waits', async () => {
  await networkCase(stall, async ({ network, state, server }) => {
    await state.set('lookups.requestAttempts', '5');
    const controller = new AbortController();
    const pending = network.fetch(authority(60), 'https://fixture.test/', {
      signal: controller.signal,
    }, limits);
    await eventually(() => server.hits.length === 1);
    controller.abort(new Error('caller cancelled'));
    await assertRejects(() => pending, Error, 'caller cancelled');
    const start = performance.now();
    await assertRejects(
      () =>
        network.fetch(authority(60), 'https://fixture.test/', {}, {
          ...limits,
          timeoutMs: 100,
        }),
      Error,
      'timed out',
    );
    assert(performance.now() - start < 500);
    assertEquals(server.hits.length, 1);
  });
});

/**
 * A server holds its response on this. The request's own limit of the same
 * length was armed before the request arrived, so it always expires first.
 */
const limitPassed = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const downloadLimits = { timeoutMs: 500, maxBytes: 10000 };
const bodyStart = 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab';
const downloads = (dir: string) =>
  [...Deno.readDirSync(dir)].map((entry) => entry.name).filter((name) =>
    name.startsWith('episode')
  );
Deno.test('createDeadline keeps its first expiry while running and waits afresh after a stop', async () => {
  const events: string[] = [];
  const deadline = createDeadline(50, () => events.push('expired'));
  deadline.start();
  const later = limitPassed(50).then(() => events.push('later'));
  // Restarting the wait here would put the expiry after the later timer.
  deadline.start();
  await later;
  assertEquals(events, ['expired', 'later']);

  events.length = 0;
  deadline.stop();
  deadline.start();
  deadline.stop();
  await limitPassed(50);
  assertEquals(events, []);

  deadline.start();
  await limitPassed(50);
  assertEquals(events, ['expired']);
  deadline.stop();
});
Deno.test('a file download that keeps progressing outlives its response limit', async () => {
  await networkCase(async (conn) => {
    await write(conn, bodyStart);
    await limitPassed(downloadLimits.timeoutMs);
    await write(conn, 'cde');
  }, async ({ network, state, server, dir }) => {
    await state.set('lookups.requestTimeoutSeconds', '10');
    await state.set('lookups.bodyIdleSeconds', '10');
    const result = await network.toFile(
      authority(),
      'https://fixture.test/',
      `${dir}/episode`,
      downloadLimits,
    );
    assertEquals(result.size, 5);
    assertEquals(await Deno.readTextFile(`${dir}/episode`), 'abcde');
    assertEquals(downloads(dir), ['episode']);
    assertEquals(server.hits.length, 1);
  });
});
Deno.test('a file download shares one response limit across redirects when headers never arrive', async () => {
  await networkCase(async (conn, path) => {
    if (path !== '/') return await stall(conn);
    await write(
      conn,
      'HTTP/1.1 302 Found\r\nLocation: /silent\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    );
  }, async ({ network, state, server, dir }) => {
    await state.set('lookups.requestTimeoutSeconds', '10');
    await assertRejects(
      () =>
        network.toFile(
          authority(),
          'https://fixture.test/',
          `${dir}/episode`,
          downloadLimits,
        ),
      Error,
      'Lookup request timed out',
    );
    assertEquals(server.hits.map((h) => h.path), ['/', '/silent']);
    assertEquals(downloads(dir), []);
  });
});
Deno.test('a file download that stalls after its response limit fails by the idle limit and leaves no file', async () => {
  await networkCase(async (conn) => {
    await write(conn, bodyStart);
    await limitPassed(downloadLimits.timeoutMs);
    await write(conn, 'c');
    await stall(conn);
  }, async ({ network, state, server, dir }) => {
    await state.set('lookups.requestTimeoutSeconds', '10');
    await state.set('lookups.bodyIdleSeconds', '1');
    await state.set('lookups.requestAttempts', '1');
    await assertRejects(
      () =>
        network.toFile(
          authority(),
          'https://fixture.test/',
          `${dir}/episode`,
          downloadLimits,
        ),
      Error,
      'body idle timed out',
    );
    assertEquals(server.hits.length, 1);
    assertEquals(downloads(dir), []);
  });
});
Deno.test('a file download retried after a late body failure gets its own response limit', async () => {
  await networkCase(async (conn, path, hit) => {
    if (hit % 2 === 0) {
      return path === '/silent' ? await stall(conn) : await answer(conn);
    }
    await write(conn, bodyStart);
    await limitPassed(downloadLimits.timeoutMs);
    // Returning drops the connection before the declared length.
  }, async ({ network, state, server, dir }) => {
    await state.set('lookups.requestTimeoutSeconds', '10');
    await state.set('lookups.bodyIdleSeconds', '10');
    const download = (path: string) =>
      network.toFile(
        authority(),
        `https://fixture.test${path}`,
        `${dir}/episode`,
        downloadLimits,
      );
    assertEquals((await download('/recovers')).size, 2);
    assertEquals(await Deno.readTextFile(`${dir}/episode`), 'ok');
    await assertRejects(
      () => download('/silent'),
      Error,
      'Lookup request timed out',
    );
    assertEquals(server.hits.map((h) => h.path), [
      '/recovers',
      '/recovers',
      '/silent',
      '/silent',
    ]);
    assertEquals(downloads(dir), ['episode']);
  });
});
Deno.test('a bounded in-memory fetch keeps its total limit while the body is arriving', async () => {
  await networkCase(async (conn) => {
    await write(conn, bodyStart);
    await stall(conn);
  }, async ({ network, state, server }) => {
    await state.set('lookups.requestTimeoutSeconds', '10');
    await state.set('lookups.bodyIdleSeconds', '10');
    await assertRejects(
      () =>
        network.fetch(
          authority(),
          'https://fixture.test/',
          {},
          downloadLimits,
        ),
      Error,
      'Lookup request timed out',
    );
    assertEquals(server.hits.length, 1);
  });
});
Deno.test('connection failures retry, while HTTP errors and policy failures do not', async () => {
  await networkCase(async (conn, path, hit) => {
    if (path === '/connect' && hit === 1) return; // EOF before headers.
    if (path === '/http') {
      return await write(
        conn,
        'HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
    }
    if (path === '/large') {
      return await write(
        conn,
        'HTTP/1.1 200 OK\r\nContent-Length: 999999\r\nConnection: close\r\n\r\n',
      );
    }
    await answer(conn);
  }, async ({ network, server }) => {
    assertEquals(
      await (await network.fetch(
        authority(),
        'https://fixture.test/connect',
        {},
        limits,
      )).text(),
      'ok',
    );
    assertEquals(
      (await network.fetch(
        authority(),
        'https://fixture.test/http',
        {},
        limits,
      )).status,
      503,
    );
    await assertRejects(
      () =>
        network.fetch(authority(), 'https://fixture.test/large', {}, limits),
      Error,
      'size cap',
    );
    await assertRejects(
      () => network.fetch(authority(), 'https://forbidden.test/', {}, limits),
      Error,
      'not granted',
    );
    assertEquals(server.hits.map((h) => h.path), [
      '/connect',
      '/connect',
      '/http',
      '/large',
    ]);
  });
});

Deno.test('preConnectFailure accepts only errors raised before a server was reached', () => {
  const coded = (code: string) => Object.assign(new Error(code), { code });
  for (
    const code of [
      'ENETUNREACH',
      'EHOSTUNREACH',
      'EADDRNOTAVAIL',
      'EAFNOSUPPORT',
      'ECONNREFUSED',
    ]
  ) assert(preConnectFailure(coded(code)), code);
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EPIPE']) {
    assert(!preConnectFailure(coded(code)), code);
  }
  assert(!preConnectFailure(new Error('Lookup response timed out')));
  assert(!preConnectFailure(undefined));
  assert(!preConnectFailure(null));
});
Deno.test('attemptAddresses rotates past the last address, untried first, unreachable last', () => {
  const all = ['a', 'b', 'c', 'd'];
  assertEquals(attemptAddresses(all, new Map()), all);
  assertEquals(attemptAddresses(all, new Map([['a', 'reached']]), 'a'), [
    'b',
    'c',
    'd',
    'a',
  ]);
  assertEquals(
    attemptAddresses(
      all,
      new Map([['a', 'reached'], ['b', 'unreachable'], ['c', 'reached']]),
      'c',
    ),
    ['d', 'a', 'c', 'b'],
  );
  // Resolver answers may change between attempts.
  assertEquals(attemptAddresses(['x', 'y'], new Map(), 'gone'), ['x', 'y']);
});
Deno.test('requestFirstReachable moves past unreachable addresses and stops at the first that reaches a server', async () => {
  const coded = (code: string) => Object.assign(new Error(code), { code });
  const signal = new AbortController().signal;
  const tried: string[] = [];
  const outcomes: AddressOutcomes = new Map();
  assertEquals(
    await requestFirstReachable(
      ['v6', 'v4', 'other'],
      outcomes,
      signal,
      (a) => {
        tried.push(a);
        return a === 'v6'
          ? Promise.reject(coded('ENETUNREACH'))
          : Promise.resolve(a);
      },
    ),
    'v4',
  );
  assertEquals(tried, ['v6', 'v4']);
  assertEquals([...outcomes], [['v6', 'unreachable'], ['v4', 'reached']]);

  tried.length = 0;
  outcomes.clear();
  await assertRejects(
    () =>
      requestFirstReachable(['a', 'b', 'c'], outcomes, signal, (a) => {
        tried.push(a);
        return Promise.reject(
          a === 'a' ? coded('ECONNREFUSED') : coded('ECONNRESET'),
        );
      }),
    Error,
    'ECONNRESET',
  );
  assertEquals(tried, ['a', 'b']);
  assertEquals(outcomes.get('b'), 'reached');

  outcomes.clear();
  await assertRejects(
    () =>
      requestFirstReachable(
        ['a', 'b'],
        outcomes,
        signal,
        (a) =>
          Promise.reject(coded(a === 'a' ? 'ECONNREFUSED' : 'EHOSTUNREACH')),
      ),
    Error,
    'EHOSTUNREACH',
  );

  const aborted = new AbortController();
  aborted.abort();
  tried.length = 0;
  await assertRejects(
    () =>
      requestFirstReachable(['a', 'b'], new Map(), aborted.signal, (a) => {
        tried.push(a);
        return Promise.reject(coded('ECONNREFUSED'));
      }),
    Error,
    'ECONNREFUSED',
  );
  assertEquals(tried, ['a']);
});

const unreachableV6 = '2001:db8::1';
// The route to an IPv6 address depends on the machine running the tests, so
// the unreachable address fails the way a host without IPv6 fails it.
const withUnreachableV6: typeof pinnedRequest = (url, address, ...rest) =>
  address === unreachableV6
    ? Promise.reject(
      Object.assign(new Error(`connect ENETUNREACH ${address}`), {
        code: 'ENETUNREACH',
      }),
    )
    : pinnedRequest(url, address, ...rest);
async function addressCase(
  addresses: (port: number) => string[],
  handler: Parameters<typeof fixture>[0],
  run: (s: {
    state: ReturnType<typeof createState>;
    network: ReturnType<typeof createLookupNetwork>;
    server: Awaited<ReturnType<typeof fixture>>;
    tried: string[];
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  const store = await openStore(`${dir}/data`);
  const state = createState(store);
  const server = await fixture(handler);
  const tried: string[] = [];
  const network = createLookupNetwork({
    // A named endpoint host: node:http connects to a numeric URL host directly
    // and would bypass the resolved address the request is pinned to.
    fixtures: { 'fixture.test': `http://fixture.invalid:${server.port}` },
    resolve: () => Promise.resolve(addresses(server.port)),
    request: (url, address, ...rest) => {
      tried.push(address);
      return withUnreachableV6(url, address, ...rest);
    },
    state,
  });
  try {
    await state.set('lookups.requestTimeoutSeconds', '0.2');
    await state.set('lookups.bodyIdleSeconds', '0.05');
    await state.set('lookups.requestAttempts', '2');
    await run({ state, network, server, tried });
  } finally {
    await server.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}
Deno.test('a retry after a stalled address skips an unreachable address and reaches the next working one', async () => {
  let working: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await addressCase(
      () => ['127.0.0.1', unreachableV6, '127.0.0.2'],
      stall,
      async ({ network, server, tried }) => {
        working = await fixture(
          (conn) => answer(conn),
          '127.0.0.2',
          server.port,
        );
        const result = await network.fetch(
          authority(),
          'https://fixture.test/',
          {},
          limits,
        );
        assertEquals(await result.text(), 'ok');
        assertEquals(tried, ['127.0.0.1', unreachableV6, '127.0.0.2']);
        assertEquals(server.hits.length, 1);
        assertEquals(working.hits.length, 1);
      },
    );
  } finally {
    await working?.close();
  }
});
Deno.test('only unreachable addresses fail the request with the unreachable error, not a timeout', async () => {
  // 127.0.0.3 on the fixture port refuses for real: nothing listens there.
  await addressCase(
    () => ['127.0.0.3', unreachableV6],
    (conn) => answer(conn),
    async ({ network, server, tried }) => {
      await assertRejects(
        () => network.fetch(authority(), 'https://fixture.test/', {}, limits),
        Error,
        'ENETUNREACH',
      );
      assertEquals(tried.slice(0, 2), ['127.0.0.3', unreachableV6]);
      assertEquals(server.hits.length, 0);
    },
  );
});
Deno.test('attempt count is unchanged for a server that answers with an error or drops the connection', async () => {
  await addressCase(
    () => ['127.0.0.1', unreachableV6],
    async (conn, path) => {
      if (path === '/drop') return; // EOF before headers.
      await write(
        conn,
        'HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
    },
    async ({ network, state, server }) => {
      await state.set('lookups.requestAttempts', '3');
      assertEquals(
        (await network.fetch(
          authority(),
          'https://fixture.test/http',
          {},
          limits,
        )).status,
        503,
      );
      assertEquals(server.hits.map((h) => h.path), ['/http']);
      await assertRejects(() =>
        network.fetch(authority(), 'https://fixture.test/drop', {}, limits)
      );
      assertEquals(server.hits.map((h) => h.path), [
        '/http',
        '/drop',
        '/drop',
        '/drop',
      ]);
    },
  );
});

for (const fail of [false, true]) {
  Deno.test(`lookup job ${fail ? 'fails only after request attempts' : 'recovers both RPC search and core image stalls; HTTP cover sees bytes'}`, async () => {
    const dir = await Deno.makeTempDir();
    const store = await openStore(`${dir}/data`);
    const state = createState(store);
    const image = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    const counts = new Map<string, number>();
    const server = await fixture(async (conn, path) => {
      const count = (counts.get(path) ?? 0) + 1;
      counts.set(path, count);
      if (path === '/search' && (fail || count === 1)) return await stall(conn);
      if (path === '/image' && count === 1) {
        await write(conn, 'HTTP/1.1 200 OK\r\nContent-Length: 9999\r\n\r\nx');
        return await stall(conn);
      }
      await answer(
        conn,
        path === '/image' ? image : new TextEncoder().encode('ok'),
        path === '/image' ? 'image/jpeg' : 'text/plain',
      );
    });
    let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
    try {
      const cfg = {
        listen: undefined,
        dataDir: `${dir}/data`,
        user: 'admin',
        password: 'test',
        secret: 'g4',
        version: 'test',
      };
      await seedFirstUser(store, cfg);
      await pictured(`${dir}/music/Album/song.mp3`);
      await createLibraries(store).add('Music', `${dir}/music`);
      await scanLibrary(store);
      await lookupPlugin(
        `${dir}/lookups`,
        `export default { async cover(item, ctx) {
      await ctx.fetch('https://fixture.test/search');
      return { candidates: [{ target: { type: 'album', id: item.id }, confidence: 'strong', values: { 'album.image.front': { url: 'https://fixture.test/image' } } }] };
    } };`,
      );
      await state.set('lookups.plugin.fixture.hosts', 'fixture.test');
      const network = createLookupNetwork({
        fixtures: { 'fixture.test': server.origin },
        state,
      });
      assertEquals(await state.getTyped('lookups.requestTimeoutSeconds'), 10);
      assertEquals(await state.getTyped('lookups.bodyIdleSeconds'), 10);
      assertEquals(await state.getTyped('lookups.requestAttempts'), 2);
      await state.set('lookups.requestTimeoutSeconds', '0.2');
      await state.set('lookups.bodyIdleSeconds', '0.05');
      await state.set('lookups.jobTimeoutSeconds', '5');
      await state.set('lookups.maxAttempts', '1');
      runner = await createLookupRunner({
        store,
        state,
        dataDir: cfg.dataDir,
        builtin: `${dir}/lookups`,
        network,
      });
      await runner.hosts[0].start();
      const album =
        (await store.catalog.listAlbums({ sort: 'name', size: 10, offset: 0 }))[
          0
        ];
      const start = performance.now();
      await runner.request({ type: 'album', id: album.id }, 'all');
      await eventually(
        async () =>
          (await store.lookups.stats('fixture'))[fail ? 'failed' : 'done'] ===
            1,
        2500,
      );
      assert(
        performance.now() - start < 2500,
        'Request retries must finish before 5s job budget',
      );
      const [job] = await rawSql(store).all<
        { attempts: number; lastError: string | null }
      >('SELECT attempts, last_error AS lastError FROM lookup_jobs');
      assertEquals(job.attempts, 1);
      assertEquals(counts.get('/search'), 2);
      if (fail) {
        assert(job.lastError?.includes('response timed out'));
        assertEquals(
          await store.candidates.candidatesFor('album', album.id),
          [],
        );
      } else {
        assertEquals(counts.get('/image'), 2);
        const library = createLibrary(store);
        const app = facade(
          await pathfinder({ roots: ['core/'], app: { store, cfg } }),
          await loadLayers({
            app: {
              cfg,
              state,
              library,
              artwork: createArtwork(library),
              user: createUserService(store, cfg),
            },
          }),
        );
        const response = await app(
          new Request(
            `http://x/rest/getCoverArt.view?u=admin&p=test&v=1.16.1&c=g4&id=${album.id}`,
          ),
        );
        assertEquals(response.status, 200);
        assertEquals(response.headers.get('content-type'), 'image/jpeg');
        assertEquals(new Uint8Array(await response.arrayBuffer()), image);
      }
    } finally {
      await runner?.close();
      await server.close();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
