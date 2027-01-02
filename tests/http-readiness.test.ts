import {
  assert,
  assertEquals,
  AssertionError,
  assertRejects,
} from '@std/assert';
import {
  askUntil,
  createTestHttp,
  hangGuard,
  withinRunningTime,
} from './helpers/http.ts';
import { reservePorts } from './helpers/ports.ts';

function serve(handler: (request: Request) => Response | Promise<Response>) {
  using ports = reservePorts(1);
  const [port] = ports.ports;
  ports.release();
  const server = Deno.serve(
    { hostname: '0.0.0.0', port, onListen() {} },
    handler,
  );
  return { server, origin: `http://melofon.home:${port}` };
}

Deno.test('HTTP hang guard: standing still does not use up its time, running does', async () => {
  const wall = AbortSignal.timeout(200);
  const guard = hangGuard(200);
  await withinRunningTime(200, async (signal) => {
    const start = performance.now();
    while (performance.now() - start < 400);
    // One turn of the timers, the first chance for either to run out.
    await new Promise((resolve) => setTimeout(resolve));
    assertEquals([signal.aborted, wall.aborted], [false, true]);
    assertEquals(guard.aborted, false);
  });
  // The guard alone keeps nothing alive.
  await withinRunningTime(
    20_000,
    (signal) =>
      new Promise((resolve, reject) => {
        guard.addEventListener('abort', resolve);
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  );
  assertEquals([guard.aborted, guard.reason.name], [true, 'TimeoutError']);
  const error = await assertRejects(
    () =>
      withinRunningTime(
        200,
        (signal) =>
          new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason))
          ),
      ),
    DOMException,
  );
  assertEquals(error.name, 'TimeoutError');
});

Deno.test('HTTP readiness: wait for health and a slow response without replaying a mutation', async () => {
  const gate = Promise.withResolvers<void>();
  const firstHealth = Promise.withResolvers<void>();
  let healthy = false;
  let mutations = 0;
  let healthChecks = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const { server, origin } = serve(async (request) => {
    if (new URL(request.url).pathname === '/_/health') {
      healthChecks++;
      // The mutation cannot publish healthy until this response is built.
      firstHealth.resolve();
      return Response.json({ ok: healthy }, { status: healthy ? 200 : 503 });
    }
    mutations++;
    timer = setTimeout(() => gate.resolve(), 5500);
    await Promise.all([gate.promise, firstHealth.promise]);
    healthy = true;
    return Response.json({ committed: true }, { status: 201 });
  });
  const http = createTestHttp(origin);
  try {
    const [response] = await Promise.all([
      http.request('/mutation', { method: 'POST' }),
      // Deliberately deliver the first probe after the mutation's delay. It
      // must still observe not-ready before the mutation publishes healthy.
      gate.promise.then(() => http.ready()),
    ]);
    assertEquals(response.status, 201);
    assertEquals(await response.json(), { committed: true });
    assertEquals(mutations, 1);
    assert(healthy && healthChecks > 1);
  } finally {
    clearTimeout(timer);
    gate.resolve();
    firstHealth.resolve();
    await server.shutdown();
  }
});

Deno.test('HTTP readiness: an outer hang bound cancels an in-flight state probe', async () => {
  const gate = Promise.withResolvers<void>();
  const { server, origin } = serve(async () => {
    await gate.promise;
    return Response.json({ ok: true });
  });
  const http = createTestHttp(origin, { safetyMs: 100 });
  try {
    await assertRejects(
      () => http.ready(),
      Error,
      'waiting for GET /_/health to report ok=true',
    );
  } finally {
    gate.resolve();
    await server.shutdown();
  }
});

Deno.test('HTTP readiness: request hang diagnostics name the operation without credentials', async () => {
  const gate = Promise.withResolvers<void>();
  const { server, origin } = serve(async () => {
    await gate.promise;
    return new Response(null, { status: 204 });
  });
  const http = createTestHttp(origin, { safetyMs: 100 });
  try {
    const error = await assertRejects(
      () => http.request('/mutation?p=secret', { method: 'POST' }),
      Error,
      'POST /mutation: HTTP response did not arrive within 100ms hang bound',
    );
    assert(!error.message.includes('secret'));
  } finally {
    gate.resolve();
    await server.shutdown();
  }
});

Deno.test('HTTP readiness: malformed health and HTTP errors fail without retrying', async () => {
  let calls = 0;
  const { server, origin } = serve(() => {
    calls++;
    return calls === 1
      ? Response.json({ wrong: true })
      : new Response(null, { status: 500 });
  });
  const http = createTestHttp(origin);
  try {
    await assertRejects(() => http.ready(), Error, 'invalid health response');
    assertEquals(calls, 1);
    await assertRejects(() => http.ready(), Error, 'health probe');
    assertEquals(calls, 2);
    const response = await http.request('/error');
    assertEquals(response.status, 500);
    await response.body?.cancel();
  } finally {
    await server.shutdown();
  }
});

Deno.test('HTTP hang guard: an answer that stops after its headers ends with the reason', async () => {
  const { server, origin } = serve(() =>
    new Response(
      new ReadableStream({
        start: (body) => body.enqueue(new TextEncoder().encode('{')),
      }),
    )
  );
  const unlimited = new AbortController();
  try {
    const plain = await fetch(origin, { signal: hangGuard(200) });
    await assertRejects(
      () => plain.text(),
      DOMException,
      'No complete answer in 200 ms',
    );
    const http = createTestHttp(origin, { safetyMs: 200 });
    const named = await http.request('/songs?p=secret', { method: 'POST' });
    const error = await assertRejects(
      () => named.json(),
      DOMException,
      'No complete answer in 200 ms: POST /songs',
    );
    assert(!error.message.includes('secret'));
    await assertRejects(
      () =>
        askUntil(
          async () => {
            const { signal } = unlimited;
            return (await (await fetch(origin, { signal })).json()).ready;
          },
          'the songs never came',
          200,
        ),
      AssertionError,
      'the songs never came',
    );
  } finally {
    unlimited.abort();
    await server.shutdown();
  }
});
