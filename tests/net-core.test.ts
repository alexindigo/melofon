import { assert, assertEquals, assertRejects } from '@std/assert';
import { createNetwork } from '../src/lookups/net.ts';
import { openStore } from '../src/store/index.ts';
import { createState } from '../src/state.ts';
import { publicAddress } from '../src/net-address.ts';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { pinnedRequest, responseRepresentation } from '../src/net-transport.ts';
import { httpRadio } from './helpers/http-radio.ts';
import {
  encodeRepresentation,
  representationReply,
} from './helpers/http-representation.ts';
import { processOutput } from './helpers/fixture-process.ts';

const authority = {
  caller: 'core.test',
  hosts: () => true,
  trustedHosts: [
    '127.0.0.1',
    'feed.test',
    'wrong.test',
    'does-not-resolve.invalid',
  ],
  ratePerMinute: 600000,
  signal: new AbortController().signal,
};
const limits = { timeoutMs: 2000, maxBytes: 10000 };
const externalAuthority = { ...authority, trustedHosts: [] };

Deno.test('representation sizes accept only safe nonnegative integer wire lengths', () => {
  for (
    const length of [null, '', '-1', '1.5', '1e3', '12, 12', '9007199254740992']
  ) {
    const headers = new Headers(
      length === null ? {} : { 'content-length': length },
    );
    assertEquals(responseRepresentation(headers), {
      wireSize: undefined,
      bodySize: undefined,
    });
  }
  for (const length of ['0', '12', '9007199254740991']) {
    for (
      const encoding of [null, 'identity', 'gzip', 'deflate', 'br', 'unknown']
    ) {
      const headers = new Headers({ 'content-length': length });
      if (encoding !== null) headers.set('content-encoding', encoding);
      assertEquals(responseRepresentation(headers), {
        wireSize: Number(length),
        bodySize: encoding === null || encoding === 'identity'
          ? Number(length)
          : undefined,
      });
    }
  }
});

Deno.test('buffered provenance and receiving headers follow logical origins through redirects and retries', async () => {
  const [address] = await Deno.resolveDns('melofon.home', 'A');
  assert(address && !address.startsWith('127.'));
  const received: {
    path: string;
    method: string;
    body: string;
    credentials: (string | null)[];
    host: string | null;
    peer: string;
  }[] = [];
  const server = Deno.serve(
    { hostname: '0.0.0.0', port: 0, onListen() {} },
    async (request, info) => {
      const url = new URL(request.url);
      received.push({
        path: url.pathname,
        method: request.method,
        body: await request.text(),
        credentials: ['authorization', 'proxy-authorization', 'cookie'].map(
          (name) => request.headers.get(name),
        ),
        host: request.headers.get('host'),
        peer: info.remoteAddr.hostname,
      });
      if (url.pathname === '/start') {
        return new Response(null, {
          status: Number(url.searchParams.get('status') ?? 307),
          headers: { location: url.searchParams.get('target')! },
        });
      }
      if (url.pathname === '/return') {
        return new Response(null, {
          status: 308,
          headers: {
            location: 'https://feed.test/shows/news/feed.xml?edition=2',
          },
        });
      }
      return new Response('document');
    },
  );
  try {
    for (
      const [target, status] of [
        ['https://other.test/return', 307],
        ['http://feed.test/return', 307],
        ['https://feed.test:8443/return', 307],
        ['https://other.test/return', 302],
      ] as const
    ) {
      received.length = 0;
      let retry = true;
      const network = createNetwork({
        resolve: () => Promise.resolve([address]),
        fixtures: {
          'feed.test': `http://melofon.home:${server.addr.port}`,
          'other.test': `http://melofon.home:${server.addr.port}`,
        },
        async request(...args) {
          const transport = await pinnedRequest(...args);
          if (args[0].pathname === '/return' && retry) {
            retry = false;
            await transport.close();
            throw new Error('Injected transport failure after request receipt');
          }
          return transport;
        },
      });
      const headers = new Headers({
        authorization: 'Bearer fixture',
        'proxy-authorization': 'Basic fixture',
        cookie: 'fixture=yes',
        host: 'feed.test',
      });
      const payload = new TextEncoder().encode('replay');
      const result = await network.fetchResult(
        authority,
        `https://feed.test/start?status=${status}&target=${
          encodeURIComponent(target)
        }`,
        {
          method: 'post',
          headers,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(payload);
              controller.close();
            },
          }),
        },
        limits,
      );
      assertEquals(
        result.url,
        'https://feed.test/shows/news/feed.xml?edition=2',
      );
      assertEquals(await result.response.text(), 'document');
      assertEquals(received.map((entry) => entry.path), [
        '/start',
        '/return',
        '/return',
        '/shows/news/feed.xml',
      ]);
      assertEquals(received.map((entry) => [entry.method, entry.body]), [
        ['POST', 'replay'],
        ...Array(3).fill(status === 302 ? ['GET', ''] : ['POST', 'replay']),
      ]);
      assertEquals(received.map((entry) => entry.peer), Array(4).fill(address));
      assertEquals(received[0].credentials, [
        'Bearer fixture',
        'Basic fixture',
        'fixture=yes',
      ]);
      assertEquals(received[0].host, 'feed.test');
      for (const entry of received.slice(1)) {
        assertEquals(entry.credentials, [null, null, null]);
        assertEquals(entry.host, `melofon.home:${server.addr.port}`);
      }
      assertEquals(headers.get('authorization'), 'Bearer fixture');
      const direct = await network.fetchResult(
        authority,
        'https://feed.test/direct',
        {},
        limits,
      );
      assertEquals(direct.url, 'https://feed.test/direct');
      assertEquals(await direct.response.text(), 'document');
      const count = received.length;
      await assertRejects(
        () =>
          network.fetch(
            authority,
            'https://feed.test/start?target=http://private.test/secret',
            { method: 'POST', headers, body: payload },
            limits,
          ),
        Error,
        'destination refused',
      );
      assertEquals(received.length, count + 1);
    }
  } finally {
    await server.shutdown();
  }
});

Deno.test('request body collection obeys cancellation and the whole-operation timeout before transport', async () => {
  for (const cancelByCaller of [false, true]) {
    const controller = new AbortController();
    let cancelled = false;
    let connections = 0;
    const started = Promise.withResolvers<void>();
    const network = createNetwork({
      request() {
        connections++;
        return Promise.reject(new Error('Unexpected connection'));
      },
    });
    const pending = network.fetch(
      { ...authority, signal: controller.signal },
      'https://feed.test/',
      {
        method: 'POST',
        body: new ReadableStream<Uint8Array>({
          pull() {
            started.resolve();
          },
          cancel() {
            cancelled = true;
          },
        }, { highWaterMark: 0 }),
      },
      { ...limits, timeoutMs: cancelByCaller ? 2000 : 50 },
    );
    await started.promise;
    if (cancelByCaller) controller.abort(new Error('cancelled upload'));
    await assertRejects(
      () => pending,
      Error,
      cancelByCaller ? 'cancelled upload' : 'timed out',
    );
    assert(cancelled);
    assertEquals(connections, 0);
  }
});

Deno.test('outbound provenance trusts entered hosts and same-host content, not unrelated private content or cross-host redirects', async () => {
  const hits: string[] = [];
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    (request): Response => {
      const path = new URL(request.url).pathname;
      hits.push(path);
      if (path === '/redirect') {
        return Response.redirect(`http://localhost:${server.addr.port}/secret`);
      }
      if (path === '/same-redirect') {
        return Response.redirect(new URL('/image', request.url));
      }
      return Response.json({
        image: '/image',
        external: `http://localhost:${server.addr.port}/secret`,
      });
    },
  );
  try {
    const network = createNetwork({
      resolve: () => Promise.resolve(['127.0.0.1']),
    });
    const url = `http://feed.test:${server.addr.port}`;
    const context = { ...authority, trustedHosts: ['feed.test'] };
    const content = await (await network.fetch(context, url, {}, limits))
      .json();
    assertEquals(
      (await network.fetch(
        context,
        new URL(content.image, url).href,
        {},
        limits,
      )).status,
      200,
    );
    assertEquals(
      (await network.fetch(context, `${url}/same-redirect`, {}, limits)).status,
      200,
    );
    for (const input of [content.external, `${url}/redirect`]) {
      await assertRejects(
        () => network.fetch(context, input, {}, limits),
        Error,
        'destination refused',
      );
    }
    // Even another operator-approved plugin host cannot inherit a redirect's trust.
    await assertRejects(
      () =>
        network.fetch(
          {
            plugin: 'approved',
            hosts: ['feed.test', 'localhost'],
            ratePerMinute: 600000,
            signal: authority.signal,
          },
          `${url}/redirect`,
          {},
          limits,
        ),
      Error,
      'destination refused',
    );
    await assertRejects(
      () => network.fetch(externalAuthority, url, {}, limits),
      Error,
      'destination refused',
    );
    assertEquals(hits, [
      '/',
      '/image',
      '/same-redirect',
      '/image',
      '/redirect',
      '/redirect',
    ]);
  } finally {
    await server.shutdown();
  }
});

Deno.test('unspecified IPv4, IPv6 and mapped bind addresses are refused even in trusted contexts', async () => {
  for (const host of ['0.0.0.0', '[::]', '[::ffff:0.0.0.0]']) {
    const url = `http://${host}:9/`;
    await assertRejects(
      () =>
        createNetwork().fetch(
          { ...authority, trustedHosts: [new URL(url).hostname] },
          url,
          {},
          limits,
        ),
      Error,
      'destination refused',
    );
  }
  for (const address of ['0.0.0.0', '::', '::ffff:0.0.0.0']) {
    await assertRejects(
      () =>
        createNetwork({ resolve: () => Promise.resolve([address]) }).fetch(
          authority,
          'http://feed.test:9/',
          {},
          limits,
        ),
      Error,
      'destination refused',
    );
  }
});

Deno.test('environment proxies cannot bypass pinned destinations for HTTP or HTTPS', async () => {
  let proxyHits = 0, targetHits = 0;
  const proxy = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    () => {
      proxyHits++;
      return new Response('PROXY');
    },
  );
  const handler = () => {
    targetHits++;
    return new Response('TARGET');
  };
  const plain = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    handler,
  );
  const secure = Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    onListen() {},
    cert: await Deno.readTextFile(
      new URL('./fixtures/net-tls/cert.pem', import.meta.url),
    ),
    key: await Deno.readTextFile(
      new URL('./fixtures/net-tls/key.pem', import.meta.url),
    ),
  }, handler);
  try {
    for (
      const url of [
        `http://feed.test:${plain.addr.port}/`,
        `https://feed.test:${secure.addr.port}/`,
      ]
    ) {
      const proxyUrl = `http://127.0.0.1:${proxy.addr.port}`;
      const output = await processOutput((signal) =>
        new Deno.Command(Deno.execPath(), {
          args: [
            'run',
            '--frozen',
            '--cached-only',
            '--node-modules-dir=manual',
            '--allow-net',
            '--allow-env',
            '--allow-read',
            new URL('./fixtures/net-proxy-consumer.ts', import.meta.url)
              .pathname,
            url,
          ],
          env: {
            NODE_USE_ENV_PROXY: '1',
            HTTP_PROXY: proxyUrl,
            HTTPS_PROXY: proxyUrl,
            http_proxy: proxyUrl,
            https_proxy: proxyUrl,
            NO_PROXY: '',
            no_proxy: '',
          },
          signal,
          stdout: 'piped',
          stderr: 'piped',
        }).output()
      );
      assert(output.success, new TextDecoder().decode(output.stderr));
      assert(
        new TextDecoder().decode(output.stdout).includes(
          'PROXY_CONSUMER 200 TARGET',
        ),
      );
    }
    assertEquals(proxyHits, 0);
    assertEquals(targetHits, 2);
  } finally {
    await plain.shutdown();
    await secure.shutdown();
    await proxy.shutdown();
  }
});

Deno.test({
  name: 'DNS rebinding cannot replace a checked public address at connect time',
  permissions: { net: ['localhost', '127.0.0.1'] },
  async fn() {
    let hits = 0, resolutions = 0;
    const server = Deno.serve(
      { hostname: '127.0.0.1', port: 0, onListen() {} },
      () => {
        hits++;
        return new Response('private');
      },
    );
    try {
      const network = createNetwork({
        state: {
          declare() {},
          getTyped: (key) =>
            Promise.resolve(key === 'lookups.requestAttempts' ? 1 : undefined),
        },
        resolve: () =>
          Promise.resolve([
            ++resolutions === 1 ? '93.184.216.34' : '127.0.0.1',
          ]),
      });
      // The numeric public connection is refused by this test's narrowed Deno
      // permission, before any external traffic. An unpinned localhost lookup
      // would reach the private fixture and fail these assertions.
      await assertRejects(
        () =>
          network.fetch(
            authority,
            `http://localhost:${server.addr.port}/`,
            {},
            limits,
          ),
        Error,
        '93.184.216.34',
      );
      assertEquals(resolutions, 1);
      assertEquals(hits, 0);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test('pinned HTTPS preserves TLS certificate and logical hostname verification', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(`${dir}/data`);
  const state = createState(store);
  const cert = await Deno.readTextFile(
    new URL('./fixtures/net-tls/cert.pem', import.meta.url),
  );
  const key = await Deno.readTextFile(
    new URL('./fixtures/net-tls/key.pem', import.meta.url),
  );
  let hits = 0;
  const server = Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    cert,
    key,
    onListen() {},
  }, (request) => {
    hits++;
    return new Response(request.headers.get('host'));
  });
  try {
    const network = createNetwork({
      state,
      ca: cert,
      resolve: () => Promise.resolve(['127.0.0.1']),
    });
    await state.set('lookups.requestAttempts', '1');
    const response = await network.fetch(
      authority,
      `https://feed.test:${server.addr.port}/`,
      {},
      limits,
    );
    assertEquals(await response.text(), `feed.test:${server.addr.port}`);
    const error = await assertRejects(() =>
      network.fetch(
        authority,
        `https://wrong.test:${server.addr.port}/`,
        {},
        limits,
      )
    );
    assert(
      /certificate|hostname|not valid|cert/i.test(String(error)),
      String(error),
    );
    const untrusted = createNetwork({
      state,
      resolve: () => Promise.resolve(['127.0.0.1']),
    });
    await assertRejects(() =>
      untrusted.fetch(
        authority,
        `https://feed.test:${server.addr.port}/`,
        {},
        limits,
      )
    );
    assertEquals(
      hits,
      1,
      'neither wrong hostname nor an untrusted CA reaches the HTTP consumer',
    );
  } finally {
    await server.shutdown();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('core buffered/file consumers decode gzip, deflate and br with decoded-byte caps', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(`${dir}/data`);
  const state = createState(store);
  const plain = 'decoded feed data '.repeat(1000);
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    (request) => {
      const encoding = new URL(request.url).pathname.slice(1);
      const bytes = new TextEncoder().encode(plain);
      const body = encoding === 'gzip'
        ? gzipSync(bytes)
        : encoding === 'deflate'
        ? deflateSync(bytes)
        : brotliCompressSync(bytes);
      return new Response(body, {
        headers: {
          'content-encoding': encoding,
          'content-length': String(body.length),
        },
      });
    },
  );
  try {
    const network = createNetwork({ state });
    for (const encoding of ['gzip', 'deflate', 'br']) {
      const url = `http://127.0.0.1:${server.addr.port}/${encoding}`;
      const response = await network.fetch(authority, url, {}, {
        ...limits,
        maxBytes: 20000,
      });
      assertEquals(await response.text(), plain);
      await network.toFile(authority, url, `${dir}/${encoding}`, {
        ...limits,
        maxBytes: 20000,
      });
      assertEquals(await Deno.readTextFile(`${dir}/${encoding}`), plain);
      await assertRejects(
        () =>
          network.toFile(authority, url, `${dir}/large`, {
            ...limits,
            maxBytes: 1000,
          }),
        Error,
        'size cap',
      );
    }
  } finally {
    await server.shutdown();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('R15 streaming leases expose decoded bytes separately from original wire length and release canceled bodies', async () => {
  const bytes = new TextEncoder().encode(
    'representation boundary '.repeat(10000),
  );
  for (const coding of ['identity', 'gzip', 'deflate', 'br'] as const) {
    const wire = encodeRepresentation(bytes, coding);
    for (const framing of ['length', 'missing', 'chunked'] as const) {
      const respond = function respond() {
        return representationReply(wire, coding, framing);
      };
      const origin = httpRadio(respond, { requireMetadata: false });
      const network = createNetwork();
      const grant = { ...authority, trustedHosts: ['melofon.home'] };
      try {
        const lease = await network.stream(grant, `${origin.origin}/whole`, {
          headers: { 'Accept-Encoding': 'identity' },
        });
        try {
          assertEquals(
            origin.requests[0].headers.get('accept-encoding'),
            'identity',
          );
          assertEquals(
            lease.response.headers.get('content-length'),
            framing === 'length' ? String(wire.length) : null,
          );
          assertEquals(lease.representation, {
            wireSize: framing === 'length' ? wire.length : undefined,
            bodySize: framing === 'length' && coding === 'identity'
              ? bytes.length
              : undefined,
          });
          const decoded = new Uint8Array(await lease.response.arrayBuffer());
          assertEquals(decoded, bytes);
          console.log('R15 streaming representation:', {
            coding,
            framing,
            wireBytes: wire.length,
            decodedBytes: decoded.length,
          });
        } finally {
          await lease.close();
        }
        const canceled = await network.stream(
          grant,
          `${origin.origin}/cancel`,
          {
            headers: { 'Accept-Encoding': 'identity' },
          },
        );
        const reader = canceled.response.body!.getReader();
        try {
          assertEquals((await reader.read()).done, false);
          await reader.cancel();
        } finally {
          reader.releaseLock();
          await canceled.close();
        }
      } finally {
        await origin.close();
      }
      assertEquals(origin.closed, 2);
    }
  }
});

Deno.test('core network defaults refuse private IPv4/IPv6 and unusual numeric URL forms before connection', async () => {
  const network = createNetwork();
  for (
    const host of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.1.1',
      '192.168.2.2',
      '169.254.169.254',
      '0.0.0.0',
      '100.64.0.1',
      '[::1]',
      '[::]',
      '[fc00::1]',
      '[fe80::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:192.168.1.1]',
      '2130706433',
      '0x7f000001',
      '127.1',
    ]
  ) {
    await assertRejects(
      () => network.fetch(externalAuthority, `http://${host}:9/`, {}, limits),
      Error,
      'destination refused',
    );
  }
  for (
    const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']
  ) assert(publicAddress(ip), ip);
  for (
    const ip of [
      'invalid',
      '224.0.0.1',
      'ff02::1',
      '2002:7f00:1::',
      '2001:db8::1',
    ]
  ) assert(!publicAddress(ip), ip);
});

Deno.test('core network rejects private/mixed DNS answers and checks every redirect hop', async () => {
  let hits = 0;
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    () => {
      hits++;
      return Response.redirect('http://localhost:9/secret');
    },
  );
  try {
    const network = createNetwork({
      fixtures: { 'fixture.test': `http://127.0.0.1:${server.addr.port}` },
      resolve: (host) =>
        Promise.resolve(
          host === 'mixed.test' ? ['8.8.8.8', '10.0.0.1'] : ['127.0.0.1'],
        ),
    });
    for (const host of ['private.test', 'mixed.test']) {
      await assertRejects(
        () => network.fetch(externalAuthority, `http://${host}/`, {}, limits),
        Error,
        'destination refused',
      );
    }
    await assertRejects(
      () => network.fetch(authority, 'http://fixture.test/', {}, limits),
      Error,
      'destination refused',
    );
    assertEquals(hits, 1, 'redirect never contacts the private destination');
    await assertRejects(
      () => createNetwork().fetch(authority, 'http://localhost:9/', {}, limits),
      Error,
      'destination refused',
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test('core file streaming pins DNS, preserves Host, enforces both byte caps and publishes only complete files', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(`${dir}/data`);
  const state = createState(store);
  const hosts: string[] = [];
  const payload = new Uint8Array(256 * 1024).map((_, i) => i % 251);
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    (request) => {
      hosts.push(request.headers.get('host')!);
      const path = new URL(request.url).pathname;
      if (path === '/http-error') {
        return new Response('not media', {
          status: 404,
        });
      }
      if (path === '/length') {
        return new Response(payload, {
          headers: { 'content-length': String(payload.length) },
        });
      }
      if (path === '/redirect') {
        return Response.redirect(
          'http://private.test/stream',
        );
      }
      let offset = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (offset === payload.length) {
              controller.close();
              return;
            }
            controller.enqueue(payload.slice(offset, offset += 1024));
          },
        }),
        { headers: { 'content-type': 'audio/mpeg' } },
      );
    },
  );
  try {
    const network = createNetwork({
      state,
      resolve: () => Promise.resolve(['127.0.0.1']),
    });
    const url = `http://does-not-resolve.invalid:${server.addr.port}`;
    const file = `${dir}/episode.mp3`;
    const result = await network.toFile(authority, `${url}/stream`, file, {
      ...limits,
      maxBytes: payload.length,
    });
    assertEquals(result, { size: payload.length, contentType: 'audio/mpeg' });
    assertEquals(await Deno.readFile(file), payload);
    assertEquals(hosts[0], `does-not-resolve.invalid:${server.addr.port}`);
    for (const path of ['/stream', '/length']) {
      await assertRejects(
        () =>
          network.toFile(authority, `${url}${path}`, file, {
            ...limits,
            maxBytes: 2000,
          }),
        Error,
        'size cap',
      );
      assertEquals(
        await Deno.readFile(file),
        payload,
        'an existing destination is never replaced by partial data',
      );
    }
    await assertRejects(
      () =>
        network.toFile(
          authority,
          `${url}/http-error`,
          `${dir}/missing`,
          limits,
        ),
      Error,
      'HTTP 404',
    );
    assertEquals(
      [...Deno.readDirSync(dir)].filter((entry) =>
        entry.name.endsWith('.part')
      ),
      [],
    );
    const count = hosts.length;
    await assertRejects(
      () => network.toFile(externalAuthority, `${url}/stream`, file, limits),
      Error,
      'destination refused',
    );
    assertEquals(
      hosts.length,
      count,
      'external content does not inherit another request’s trust',
    );
  } finally {
    await server.shutdown();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('stream-to-file shares timeout retry and caller cancellation without retaining partial files', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(`${dir}/data`);
  const state = createState(store);
  let hits = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    () => {
      hits++;
      if (hits === 2) return new Response('complete');
      let timer: ReturnType<typeof setTimeout>;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            timer = setTimeout(() => {
              timers.delete(timer);
              controller.close();
            }, 5000);
            timers.add(timer);
          },
          cancel() {
            clearTimeout(timer);
            timers.delete(timer);
          },
        }),
      );
    },
  );
  try {
    const network = createNetwork({ state });
    await state.set('lookups.bodyIdleSeconds', '0.05');
    await state.set('lookups.requestTimeoutSeconds', '1');
    const url = `http://127.0.0.1:${server.addr.port}/`;
    const path = `${dir}/episode`;
    await network.toFile(authority, url, path, limits);
    assertEquals(hits, 2);
    assertEquals(await Deno.readTextFile(path), 'complete');
    const cancel = new AbortController();
    const pending = network.toFile(
      { ...authority, signal: cancel.signal },
      url,
      `${dir}/cancelled`,
      limits,
    );
    const timer = setTimeout(
      () => cancel.abort(new Error('cancelled by caller')),
      20,
    );
    try {
      await assertRejects(() => pending, Error, 'cancelled by caller');
    } finally {
      clearTimeout(timer);
    }
    assertEquals(
      [...Deno.readDirSync(dir)].filter((entry) =>
        entry.name.endsWith('.part')
      ),
      [],
    );
  } finally {
    for (const timer of timers) clearTimeout(timer);
    await server.shutdown();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
