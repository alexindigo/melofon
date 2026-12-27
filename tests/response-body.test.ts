import { assertEquals, assertRejects, assertStrictEquals } from '@std/assert';
import {
  ownResponseBody,
  ResponseBodyCleanupError,
} from '../src/response-body.ts';
import { idleClock } from './helpers/idle-clock.ts';

for (const outcome of ['eof', 'error', 'cancel', 'abort', 'close'] as const) {
  Deno.test(`response body joins delayed cleanup on ${outcome}`, async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const abort = new AbortController();
    let cleanups = 0;
    let cancels = 0;
    const failure = new Error('producer failed');
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (outcome === 'eof') controller.close();
        if (outcome === 'error') controller.error(failure);
      },
      cancel() {
        cancels++;
      },
    }, { highWaterMark: 0 });
    const body = ownResponseBody(source, async function cleanup() {
      cleanups++;
      entered.resolve();
      await gate.promise;
    }, abort.signal);
    let ended = false;
    const settlement = body.settled.finally(() => ended = true);
    void settlement.catch(() => {});
    let consumer: Promise<unknown>;
    if (outcome === 'abort') {
      abort.abort(); // No reader ever acquired on the returned body.
      consumer = body.settled;
    } else if (outcome === 'close') {
      consumer = Promise.all([body.close(), body.close()]);
    } else if (outcome === 'cancel') {
      consumer = body.stream.cancel();
    } else {
      const reader = body.stream.getReader();
      consumer = outcome === 'error'
        ? assertRejects(() => reader.read(), Error, 'producer failed')
        : reader.read();
    }
    await entered.promise;
    assertEquals(ended, false);
    assertEquals(cleanups, 1);
    gate.resolve();
    await consumer;
    if (outcome === 'error') {
      await assertRejects(() => settlement, Error, 'producer failed');
    } else await settlement;
    assertEquals(
      cancels,
      ['cancel', 'abort', 'close'].includes(outcome) ? 1 : 0,
    );
    assertEquals(source.locked, false);
  });
}

Deno.test('response body ends once nobody takes the next piece, and every piece waits afresh', async () => {
  const clock = idleClock();
  const waitingWhileProducing: number[] = [];
  let cancellation: unknown;
  let cleanups = 0;
  const body = ownResponseBody(
    new ReadableStream<number>({
      pull(controller) {
        waitingWhileProducing.push(clock.running());
        controller.enqueue(waitingWhileProducing.length);
      },
      cancel(reason) {
        cancellation = reason;
      },
    }, { highWaterMark: 0 }),
    () => {
      cleanups++;
    },
    undefined,
    clock.deadline.bind(undefined, 1),
  );
  // An answer which was never read at all counts too.
  assertEquals([clock.started(), clock.running()], [1, 1]);
  const reader = body.stream.getReader();
  for (let piece = 1; piece <= 50; piece++) {
    assertEquals((await reader.read()).value, piece);
    assertEquals([clock.started(), clock.running()], [piece + 1, 1]);
  }
  // Producing the next piece is our own time, not the client's.
  assertEquals(waitingWhileProducing, Array(50).fill(0));
  clock.expire();
  await body.settled;
  await assertRejects(() => reader.read(), DOMException, 'stopped being read');
  assertEquals((cancellation as DOMException).name, 'TimeoutError');
  assertEquals([cleanups, clock.running()], [1, 0]);
});

Deno.test('response body stops waiting when it ends by itself or is cancelled', async () => {
  for (const cancel of [false, true]) {
    const clock = idleClock();
    const body = ownResponseBody(
      new Blob(['piece']).stream(),
      undefined,
      undefined,
      clock.deadline.bind(undefined, 1),
    );
    if (cancel) await body.stream.cancel();
    else assertEquals(await new Response(body.stream).text(), 'piece');
    await body.settled;
    assertEquals(clock.running(), 0);
  }
});

Deno.test('response body retains producer and independent cleanup failures', async () => {
  const producer = new Error('producer');
  const cleanup = new Error('cleanup');
  const body = ownResponseBody(
    new ReadableStream({
      start(controller) {
        controller.error(producer);
      },
    }),
    function failCleanup() {
      throw cleanup;
    },
  );
  const error = await assertRejects(
    () => body.stream.getReader().read(),
    AggregateError,
  );
  assertEquals(error.errors, [producer, cleanup]);
  const receipt = await assertRejects(
    () => body.settled,
    ResponseBodyCleanupError,
  );
  assertStrictEquals(receipt.originalFailure?.error, producer);
  assertEquals(receipt.cleanupErrors, [cleanup]);
});

Deno.test('unread producer failure still joins cleanup and retains its rejected receipt', async () => {
  const cleaned = Promise.withResolvers<void>();
  const body = ownResponseBody(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('unread failure'));
      },
    }),
    function cleanup() {
      cleaned.resolve();
    },
  );
  await cleaned.promise;
  await assertRejects(() => body.settled, Error, 'unread failure');
  await assertRejects(
    () => body.stream.getReader().read(),
    Error,
    'unread failure',
  );
});

for (const abortBeforeStart of [false, true]) {
  Deno.test(`closing an already-errored source preserves delivery identity (preaborted=${abortBeforeStart})`, async () => {
    const producer = new Error('already errored');
    let cleaned = 0;
    let canceled = 0;
    const source = new ReadableStream({
      start(controller) {
        controller.error(producer);
      },
      cancel() {
        canceled++;
      },
    });
    const body = ownResponseBody(source, function cleanup() {
      cleaned++;
    }, abortBeforeStart ? AbortSignal.abort() : undefined);
    const failure = await assertRejects(
      () => body.close(),
      Error,
      'already errored',
    );
    assertStrictEquals(failure, producer);
    assertStrictEquals(await assertRejects(() => body.settled), producer);
    assertStrictEquals(
      await assertRejects(() => body.stream.getReader().read()),
      producer,
    );
    assertEquals([cleaned, canceled, source.locked], [1, 0, false]);
  });
}

Deno.test('nested already-errored body retains cleanup classification when outer closes', async () => {
  const producer = new Error('producer');
  const cleanup = new Error('inner cleanup');
  const outerCleanup = new Error('outer cleanup');
  const inner = ownResponseBody(
    new ReadableStream({
      start(controller) {
        controller.error(producer);
      },
    }),
    function failCleanup() {
      throw cleanup;
    },
  );
  await assertRejects(() => inner.settled, ResponseBodyCleanupError);
  const outer = ownResponseBody(inner.stream, function failOuterCleanup() {
    throw outerCleanup;
  });
  const failure = await assertRejects(
    () => outer.close(),
    ResponseBodyCleanupError,
  );
  assertStrictEquals(failure.originalFailure?.error, producer);
  assertEquals(failure.cleanupErrors, [cleanup, outerCleanup]);
  assertEquals(failure.errors, [producer, cleanup, outerCleanup]);
});

Deno.test('cancel callback failure remains independent of final cleanup failure', async () => {
  const cancel = new Error('cancel failed');
  const cleanup = new Error('cleanup failed');
  const body = ownResponseBody(
    new ReadableStream({
      cancel() {
        throw cancel;
      },
    }),
    function failCleanup() {
      throw cleanup;
    },
  );
  const failure = await assertRejects(
    () => body.close(),
    ResponseBodyCleanupError,
  );
  assertEquals(failure.originalFailure, undefined);
  assertEquals(failure.cleanupErrors, [cancel, cleanup]);
  assertStrictEquals(await assertRejects(() => body.close()), failure);
});

for (const failCleanup of [false, true]) {
  Deno.test(`nested cancellation joins cleanup after producer failure (cleanup fails=${failCleanup})`, async () => {
    const producer = new Error('producer failed');
    const cleanup = new Error('inner cleanup failed');
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const inner = ownResponseBody(
      new ReadableStream({
        start(controller) {
          controller.error(producer);
        },
      }),
      async function cleanupInner() {
        entered.resolve();
        await gate.promise;
        if (failCleanup) throw cleanup;
      },
    );
    let outerCleaned = false;
    const outer = ownResponseBody(inner.stream, function cleanupOuter() {
      outerCleaned = true;
    });
    await entered.promise;
    const cancel = outer.stream.cancel();
    assertEquals(outerCleaned, false);
    gate.resolve();
    if (failCleanup) {
      const error = await assertRejects(() => cancel, ResponseBodyCleanupError);
      assertEquals(error.cleanupErrors, [cleanup]);
      assertStrictEquals(error.originalFailure?.error, producer);
    } else {
      await cancel;
      assertStrictEquals(await assertRejects(() => inner.settled), producer);
    }
    await outer.settled.catch(() => {});
    assertEquals(outerCleaned, true);
  });
}
