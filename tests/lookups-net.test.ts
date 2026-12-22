import { assert, assertEquals, assertRejects } from '@std/assert';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  createLookupNetwork,
  intersectHosts,
  matchesHost,
  normalizeRequest,
  redirectRequest,
} from '../src/lookups/net.ts';
import type { Log } from '../src/logging.ts';

Deno.test('request normalization snapshots bytes and headers without consuming them on replay', async () => {
  const headers = new Headers({ 'x-caller': 'original' });
  const bytes = new TextEncoder().encode('payload');
  const init = { method: 'post', headers, body: bytes };
  const state = await normalizeRequest(
    new URL('https://feed.test/start'),
    init,
    new AbortController().signal,
  );
  headers.set('x-caller', 'changed');
  bytes.fill(0);
  assertEquals(state.method, 'POST');
  assertEquals(state.headers.get('x-caller'), 'original');
  assertEquals(new TextDecoder().decode(state.body!), 'payload');
  assertEquals(init.method, 'post');
});

Deno.test('redirect transitions remove body metadata and origin credentials without mutating prior state', async () => {
  const origin = new URL('https://feed.test/start');
  const state = await normalizeRequest(origin, {
    method: 'POST',
    body: 'payload',
    headers: {
      authorization: 'Bearer fixture',
      'proxy-authorization': 'Basic fixture',
      cookie: 'fixture=yes',
      host: 'feed.test',
      'content-encoding': 'identity',
      'content-language': 'en',
      'content-location': '/payload',
      'content-type': 'text/plain',
      'content-length': '7',
      'transfer-encoding': 'chunked',
      'x-retain': 'yes',
    },
  }, new AbortController().signal);
  for (const status of [301, 302, 303]) {
    const next = redirectRequest(
      state,
      status,
      origin,
      new URL('/end', origin),
    );
    assertEquals(next.method, 'GET');
    assertEquals(next.body, null);
    assertEquals([...next.headers.keys()].sort(), [
      'authorization',
      'cookie',
      'host',
      'proxy-authorization',
      'x-retain',
    ]);
  }
  for (
    const target of [
      'https://other.test/',
      'http://feed.test/',
      'https://feed.test:8443/',
    ]
  ) {
    const next = redirectRequest(state, 307, origin, new URL(target));
    assertEquals(next.method, 'POST');
    assertEquals(next.body, state.body);
    for (
      const header of ['authorization', 'proxy-authorization', 'cookie', 'host']
    ) {
      assertEquals(next.headers.get(header), null);
      assert(state.headers.has(header));
      assertEquals(
        redirectRequest(next, 308, new URL(target), origin).headers.get(header),
        null,
      );
    }
  }
});

Deno.test('redirect receiving endpoints observe evolved methods, bodies and credentials for every status', async () => {
  const [address] = await Deno.resolveDns('melofon.home', 'A');
  assert(address && !address.startsWith('127.'));
  const received: {
    method: string;
    body: string;
    authorization: string | null;
    type: string | null;
    peer: string;
  }[] = [];
  const server = Deno.serve(
    { hostname: '0.0.0.0', port: 0, onListen() {} },
    async (request, info) => {
      received.push({
        method: request.method,
        body: await request.text(),
        authorization: request.headers.get('authorization'),
        type: request.headers.get('content-type'),
        peer: info.remoteAddr.hostname,
      });
      const path = new URL(request.url).pathname;
      if (path.startsWith('/redirect/')) {
        return new Response(null, {
          status: Number(path.split('/')[2]),
          headers: { location: '/end' },
        });
      }
      return new Response(request.method === 'HEAD' ? null : 'ok');
    },
  );
  const network = createLookupNetwork({
    fixtures: { 'feed.test': `http://melofon.home:${server.addr.port}` },
  });
  const authority = {
    plugin: 'redirects',
    hosts: ['feed.test'],
    ratePerMinute: 600000,
    signal: new AbortController().signal,
  };
  try {
    for (const status of [301, 302, 303, 307, 308]) {
      for (const method of ['post', 'PUT', 'GET', 'HEAD']) {
        for (const encoding of ['string', 'bytes', 'stream']) {
          received.length = 0;
          const payload = new TextEncoder().encode('payload');
          const hasBody = method === 'post' || method === 'PUT';
          const body = !hasBody
            ? undefined
            : encoding === 'stream'
            ? new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(payload);
                controller.close();
              },
            })
            : encoding === 'bytes'
            ? payload
            : 'payload';
          await network.fetch(
            authority,
            `https://feed.test/redirect/${status}`,
            {
              method,
              body,
              headers: {
                authorization: 'Bearer fixture',
                'content-type': 'text/plain',
              },
            },
            { timeoutMs: 2000, maxBytes: 1000 },
          );
          const dropped =
            (status === 301 || status === 302) && method === 'post' ||
            status === 303 && hasBody;
          assertEquals(received, [
            {
              method: method.toUpperCase(),
              body: hasBody ? 'payload' : '',
              authorization: 'Bearer fixture',
              type: 'text/plain',
              peer: address,
            },
            {
              method: dropped ? 'GET' : method.toUpperCase(),
              body: hasBody && !dropped ? 'payload' : '',
              authorization: 'Bearer fixture',
              type: dropped ? null : 'text/plain',
              peer: address,
            },
          ]);
        }
      }
    }
  } finally {
    await server.shutdown();
  }
});

Deno.test('approved loopback plugin hosts are trusted while response URLs on other private hosts are refused', async () => {
  const hits: string[] = [];
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    (request): Response => {
      hits.push(new URL(request.url).pathname);
      return Response.json({
        image: `http://localhost:${server.addr.port}/private-image`,
      });
    },
  );
  const authority = {
    plugin: 'local',
    hosts: ['127.0.0.1'],
    ratePerMinute: 600000,
    signal: new AbortController().signal,
  };
  const limits = { timeoutMs: 2000, maxBytes: 1000 };
  const network = createLookupNetwork();
  try {
    const result = await (await network.fetch(
      authority,
      `http://127.0.0.1:${server.addr.port}/plugin`,
      {},
      limits,
    )).json();
    await assertRejects(
      () => network.fetch(authority, result.image, {}, limits),
      Error,
      'Host not granted',
    );
    assertEquals(hits, ['/plugin']);
  } finally {
    await server.shutdown();
  }
});

Deno.test('network grant intersection never broadens exact hosts or wildcard boundaries', () => {
  assertEquals(intersectHosts(['sub.example.test'], ['*.example.test']), [
    'sub.example.test',
  ]);
  assertEquals(intersectHosts(['*.example.test'], ['*.sub.example.test']), [
    '*.sub.example.test',
  ]);
  assertEquals(
    intersectHosts(['*.example.test'], ['example.test', 'badexample.test']),
    [],
  );
  assert(!matchesHost('*.example.test', 'example.test'));
});
Deno.test('lookup effective grants are bounded by the parent process permissions', async () => {
  const url = new URL('../src/lookups/net.ts', import.meta.url).href;
  const worker = new Worker(
    `data:application/javascript,${
      encodeURIComponent(
        `import {parentGrant} from ${
          JSON.stringify(url)
        }; postMessage(await parentGrant(['127.0.0.1','forbidden.test','*.images.test']));`,
      )
    }`,
    {
      type: 'module',
      deno: {
        permissions: {
          read: [new URL('../src', import.meta.url)],
          net: ['127.0.0.1'],
          import: false,
          env: false,
          write: false,
          ffi: false,
          run: false,
          sys: false,
        },
      },
    },
  );
  try {
    const result = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = (event) => {
        event.preventDefault();
        reject(new Error(event.message));
      };
    });
    assertEquals(result, ['127.0.0.1']);
  } finally {
    worker.terminate();
  }
});
Deno.test('lookup network checks redirects, sets user-agent, caps bodies and logs each request once', async () => {
  const logs: Record<string, unknown>[] = [];
  let hits = 0;
  const server = Deno.serve(
    { port: 0, hostname: '127.0.0.1', onListen() {} },
    (request) => {
      hits++;
      const path = new URL(request.url).pathname;
      if (path === '/redirect') {
        return Response.redirect(
          'https://forbidden.test/image',
          302,
        );
      }
      if (path === '/large') return new Response('x'.repeat(200));
      if (path === '/stream') {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(200));
              controller.close();
            },
          }),
        );
      }
      return Response.json({ ua: request.headers.get('user-agent') });
    },
  );
  const controller = new AbortController();
  const authority = {
    plugin: 'fixture',
    hosts: ['fixture.test'],
    ratePerMinute: 600000,
    signal: controller.signal,
  };
  const network = createLookupNetwork({
    fixtures: { 'fixture.test': `http://127.0.0.1:${server.addr.port}` },
    log: {
      event(_event, facts) {
        logs.push(facts);
      },
    } as Log,
  });
  const limits = { timeoutMs: 1000, maxBytes: 100 };
  try {
    const response = await network.fetch(
      authority,
      'https://fixture.test/',
      {},
      { ...limits, maxBytes: 1000 },
    );
    assert(
      (await response.json()).ua.startsWith(
        'Melofon/0.1.0 (+https://github.com/alexindigo/melofon)',
      ),
    );
    await assertRejects(
      () => network.fetch(authority, 'https://forbidden.test/', {}, limits),
      Error,
      'not granted',
    );
    await assertRejects(
      () =>
        network.fetch(authority, 'https://fixture.test/redirect', {}, limits),
      Error,
      'not granted',
    );
    await assertRejects(
      () => network.fetch(authority, 'https://fixture.test/large', {}, limits),
      Error,
      'size cap',
    );
    await assertRejects(
      () => network.fetch(authority, 'https://fixture.test/stream', {}, limits),
      Error,
      'size cap',
    );
    assertEquals(hits, 4);
    assertEquals(logs.map((l) => [l.host, l.status]), [
      ['fixture.test', 200],
      ['forbidden.test', 'error'],
      ['fixture.test', 302],
      ['forbidden.test', 'error'],
      ['fixture.test', 200],
      ['fixture.test', 200],
    ]);
  } finally {
    controller.abort();
    await server.shutdown();
  }
});
Deno.test('lookup network spaces plugin requests and aborts rate waits on timeout or revocation', async () => {
  const times: number[] = [];
  const admitted: number[] = [];
  const delivery = Promise.withResolvers<void>();
  const controller = new AbortController();
  const authority = {
    plugin: 'fixture',
    hosts: ['fixture.test'],
    ratePerMinute: 600,
    signal: controller.signal,
  };
  const network = createLookupNetwork({
    resolve: () => Promise.resolve(['192.0.2.1']),
    async request() {
      admitted.push(Date.now());
      // The earlier connection can reach the receiver after the later slot
      // has opened. This delay belongs to transport, not the rate gate.
      if (admitted.length === 2) delivery.resolve();
      await delivery.promise;
      times.push(Date.now());
      return {
        response: new Response('ok'),
        representation: {},
        close: () => Promise.resolve(),
      };
    },
  });
  const limits = { timeoutMs: 1000, maxBytes: 100 };
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  // Let the promise work between timers finish without moving virtual time.
  async function tick(ms: number) {
    await setImmediate();
    mock.timers.tick(ms);
    await setImmediate();
  }
  try {
    const both = Promise.all([
      network.fetch(authority, 'https://fixture.test/', {}, limits),
      network.fetch(authority, 'https://fixture.test/', {}, limits),
    ]);
    await tick(0);
    assertEquals(admitted, [1000]);
    await tick(99);
    assertEquals(admitted, [1000]);
    await tick(1);
    assert(admitted[1] - admitted[0] >= 80);
    assertEquals(admitted, [1000, 1100]);
    await both;
    assertEquals(times, [1100, 1100]);
    const timeout = assertRejects(
      () =>
        network.fetch(authority, 'https://fixture.test/', {}, {
          ...limits,
          timeoutMs: 10,
        }),
      Error,
      'timed out',
    );
    await tick(10);
    await timeout;
    const pending = network.fetch(
      authority,
      'https://fixture.test/',
      {},
      limits,
    );
    const revoked = assertRejects(() => pending, Error, 'revoked');
    await tick(0);
    controller.abort(new Error('revoked'));
    await revoked;
    assertEquals(admitted, [1000, 1100]);
    assertEquals(times.length, 2);
  } finally {
    controller.abort();
    delivery.resolve();
    mock.timers.reset();
  }
});
