import { assertEquals, assertRejects, assertStrictEquals } from '@std/assert';
import { createHttpRequests } from '../src/http-requests.ts';
import {
  ownResponseBody,
  ResponseBodyCleanupError,
} from '../src/response-body.ts';

Deno.test('HTTP close joins admitted mutation, late body cleanup and transport', async () => {
  const mutation = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  let committed = false;
  let ended = false;
  let seenSignal: AbortSignal | undefined;
  const info = { completed: completed.promise };
  const requests = createHttpRequests(
    async function handler(request, received) {
      assertEquals(received, info);
      seenSignal = request.signal;
      assertEquals(await request.text(), 'mutation');
      await mutation.promise;
      committed = true;
      return new Response(
        new ReadableStream({
          async cancel() {
            canceled.resolve();
            await cleanup.promise;
          },
        }),
      );
    },
  );
  const response = requests.handle(
    new Request('http://melofon.home/', {
      method: 'POST',
      body: 'mutation',
    }),
    info,
  );
  const closing = requests.close().then(() => ended = true);
  assertEquals(seenSignal?.aborted, true);
  await assertRejects(() =>
    requests.handle(new Request('http://melofon.home/'))
  );
  assertEquals(committed, false);
  assertEquals(ended, false);
  mutation.resolve();
  await response;
  await canceled.promise;
  assertEquals(committed, true);
  assertEquals(ended, false);
  cleanup.resolve();
  await Promise.resolve();
  assertEquals(ended, false);
  completed.resolve();
  await closing;
});

Deno.test('HTTP headers do not wait for body cleanup and failed release stays failed', async () => {
  const cleanup = new Error('cleanup failed');
  const requests = createHttpRequests(function handler() {
    return new Response(
      new ReadableStream({
        cancel() {
          throw cleanup;
        },
      }),
    );
  });
  const response = await requests.handle(new Request('http://melofon.home/'));
  assertEquals(response.status, 200);
  for (let attempt = 0; attempt < 2; attempt++) {
    const failure = await assertRejects(() => requests.close(), AggregateError);
    assertEquals(failure.errors.length, 1);
    assertEquals(failure.errors[0] instanceof ResponseBodyCleanupError, true);
    assertEquals(failure.errors[0].cleanupErrors, [cleanup]);
  }
});

for (const owners of [1, 2]) {
  Deno.test(`HTTP delivery failure through ${owners} body owners does not poison clean release`, async () => {
    const producer = new Error('producer failed');
    let cleaned = 0;
    let stream = new ReadableStream<Uint8Array>({
      pull() {
        throw producer;
      },
    }, { highWaterMark: 0 });
    for (let index = 0; index < owners; index++) {
      stream = ownResponseBody(stream, function cleanup() {
        cleaned++;
      }).stream;
    }
    const requests = createHttpRequests(function handler() {
      return new Response(stream);
    });
    const response = await requests.handle(new Request('http://melofon.home/'));
    const failure = await assertRejects(() => response.arrayBuffer());
    assertStrictEquals(failure, producer);
    await requests.close();
    assertEquals(cleaned, owners);
    await requests.close();
  });
}

Deno.test('HTTP retains producer plus nested cleanup failure across release attempts', async () => {
  const producer = new Error('producer failed');
  const cleanup = new Error('cleanup failed');
  const inner = ownResponseBody(
    new ReadableStream<Uint8Array>({
      pull() {
        throw producer;
      },
    }, { highWaterMark: 0 }),
    function failCleanup() {
      throw cleanup;
    },
  );
  const outer = ownResponseBody(inner.stream);
  const requests = createHttpRequests(function handler() {
    return new Response(outer.stream);
  });
  const response = await requests.handle(new Request('http://melofon.home/'));
  const delivered = await assertRejects(
    () => response.arrayBuffer(),
    ResponseBodyCleanupError,
  );
  assertStrictEquals(delivered.originalFailure?.error, producer);
  assertEquals(delivered.cleanupErrors, [cleanup]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const failure = await assertRejects(() => requests.close(), AggregateError);
    assertEquals(failure.errors, [delivered]);
  }
});
