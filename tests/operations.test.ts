import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  closingOperations,
  createOperationScope,
  isClosing,
  isStop,
  type Operation,
} from '../src/operations.ts';

Deno.test('operation scope admits synchronously, cancels every identity and joins cleanup', async () => {
  const scope = createOperationScope('Owner');
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const seen: Operation[] = [];
  let cleaned = 0;
  const start = () =>
    scope.run(async (operation) => {
      seen.push(operation);
      if (seen.length === 2) entered.resolve();
      try {
        await release.promise;
        operation.signal.throwIfAborted();
      } finally {
        cleaned++;
      }
    });
  const a = start(), b = start();
  assertEquals(
    seen.length,
    2,
    'scope admission must not reschedule owner intake',
  );
  const results = Promise.allSettled([a, b]);
  await entered.promise;
  assert(seen[0].id !== seen[1].id);
  const closing = scope.close();
  assertEquals(scope.close(), closing);
  assert(seen.every((operation) => operation.signal.aborted));
  let settled = false;
  void closing.then(() => settled = true);
  await assertRejects(() => scope.run(() => 1), Error, 'Owner is closed');
  assertEquals(settled, false);
  release.resolve();
  await closing;
  await Promise.all(seen.map((operation) => operation.settled));
  assertEquals(cleaned, 2);
  assertEquals((await results).map((result) => result.status), [
    'rejected',
    'rejected',
  ]);
});

Deno.test('operation scope close owns work before its first microtask and survives failure', async () => {
  const scope = createOperationScope('Owner');
  const error = new Error('work failed');
  let ran = false;
  const work = scope.run(async ({ signal }) => {
    assertEquals(signal.aborted, false);
    await Promise.resolve();
    assert(signal.aborted);
    ran = true;
    throw error;
  });
  const failure = assertRejects(() => work);
  const closing = scope.close();
  await closing;
  assertEquals(await failure, error);
  assertEquals(ran, true);
  assertEquals(scope.close(), closing);
});

Deno.test('operation scope installs close receipt before abort listener reentry', async () => {
  const scope = createOperationScope('Owner');
  const entered = Promise.withResolvers<void>();
  let reentered: Promise<void> | undefined;
  const work = scope.run(({ signal }) =>
    new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => {
        reentered = scope.close();
        resolve();
      }, { once: true });
      entered.resolve();
    })
  );
  await entered.promise;
  const closing = scope.close();
  assertEquals(reentered, closing);
  await closing;
  await work;
});

Deno.test('operation scope immediate port preserves sync results and owns async cleanup', async () => {
  const scope = createOperationScope('Engine');
  const result = {};
  assertEquals(scope.runImmediate(() => result), result);
  const failure = new Error('synchronous refusal');
  assertEquals(
    assertThrows(() =>
      scope.runImmediate(() => {
        throw failure;
      })
    ),
    failure,
  );
  const release = Promise.withResolvers<void>();
  let cleaned = false;
  const pending = scope.runImmediate(async ({ signal }) => {
    try {
      await release.promise;
      signal.throwIfAborted();
    } finally {
      cleaned = true;
    }
  });
  const rejected = assertRejects(() => Promise.resolve(pending), DOMException);
  const close = scope.close();
  assertEquals(cleaned, false);
  assertThrows(() => scope.runImmediate(() => 0), Error, 'closed');
  release.resolve();
  await close;
  await rejected;
  assert(cleaned);
});

Deno.test('only the reason of a stop is the stop', () => {
  const abort = new AbortController();
  const early = new Error('before');
  assertEquals(isStop(early, abort.signal), false);
  abort.abort();
  assertEquals(isStop(abort.signal.reason, abort.signal), true);
  assertEquals(
    isStop(abort.signal.reason, AbortSignal.any([abort.signal])),
    true,
  );
  assertEquals(isStop(new Error('broken'), abort.signal), false);
  assertEquals(isStop(undefined, undefined), false);
});

Deno.test('a service that closes is told from one that breaks', async () => {
  const scope = createOperationScope('Test');
  const taken = scope.run(async ({ signal }) => {
    await Promise.resolve();
    signal.throwIfAborted();
  }).catch((error) => error);
  await scope.close();
  assertEquals(isClosing(await taken), true);
  const refused = await scope.run(() => {}).catch((error) => error);
  assertEquals([refused.message, isClosing(refused)], ['Test is closed', true]);
  assertEquals(isClosing(new Error('broken')), false);
});

Deno.test('a closed scope is named until its last work has ended', async () => {
  const ours = () =>
    closingOperations().filter((name) => name.startsWith('Waiting test'));
  const work = Promise.withResolvers<void>();
  const scopes = ['B', 'A', 'A', 'idle'].map((name) =>
    createOperationScope(`Waiting test ${name}`)
  );
  const running = scopes.slice(0, 3).map((scope) =>
    scope.run(() => work.promise)
  );
  assertEquals(ours(), []);
  const closing = scopes.map((scope) => scope.close());
  assertEquals(ours(), ['Waiting test A', 'Waiting test B']);
  work.resolve();
  await Promise.all([...running, ...closing]);
  assertEquals(ours(), []);
});
