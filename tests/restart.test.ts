import { assertEquals, assertStrictEquals } from '@std/assert';
import { createTermination } from '../src/restart.ts';

Deno.test('a fatal error during shutdown shares the drain and changes the exit status', async () => {
  const drain = Promise.withResolvers<void>();
  const sequence: string[] = [];
  const termination = createTermination({
    close() {
      sequence.push('close');
      return drain.promise;
    },
    exit(code) {
      sequence.push(`exit:${code}`);
    },
  });
  const dispose = termination.watchProcess();
  const closing = termination.shutdown();
  try {
    await Promise.resolve();
    const event = new ErrorEvent('error', {
      cancelable: true,
      error: new Error('unexpected failure during drain'),
    });
    assertEquals(dispatchEvent(event), false);
    assertStrictEquals(termination.shutdown(), closing);
    assertEquals(sequence, ['close']);
  } finally {
    drain.resolve();
    await closing;
    dispose();
  }
  assertEquals(sequence, ['close', 'exit:1']);
});
