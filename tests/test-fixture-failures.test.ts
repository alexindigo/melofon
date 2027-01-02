import { assert, assertEquals, assertRejects } from '@std/assert';
import { waitForStoredPublication } from './helpers/stored-songs.ts';
import { browserCommand } from './helpers/browser.ts';

Deno.test('a startup publication deadline releases the gate and closes the server before reporting failure', async () => {
  const failure = new Error('Startup catalog publication deadline');
  const entered = Promise.withResolvers<void>();
  const events: string[] = [];
  await assertRejects(
    () =>
      waitForStoredPublication({
        entered: entered.promise,
        release() {
          events.push('release');
        },
        server: {
          shutdown() {
            events.push('shutdown');
            return Promise.resolve();
          },
        },
      }, (pending) => {
        assertEquals(pending, entered.promise);
        return Promise.reject(failure);
      }),
    Error,
    failure.message,
  );
  assertEquals(events, ['release', 'shutdown']);
});

Deno.test('a failed pending-speaker assertion exits with its own error instead of hanging in disposal', async () => {
  const root = await Deno.makeTempDir({
    prefix: 'withheld-assertion-failure-',
  });
  try {
    const result = await browserCommand(Deno.execPath(), [
      'run',
      '--frozen',
      '--cached-only',
      '-A',
      'tests/fixtures/withheld-assertion-failure.ts',
      await Deno.realPath(root),
    ], { root, timeoutMs: 10000 });
    assertEquals(result.code, 1);
    const error = new TextDecoder().decode(result.stderr);
    assert(error.includes('Injected pending speaker assertion'), error);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('the default startup publication wait has a deadline and cleans up when it fires', async () => {
  const entered = Promise.withResolvers<void>();
  const events: string[] = [];
  const original = globalThis.setInterval;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const fallback = new Promise<never>((_, reject) => {
    watchdog = setTimeout(
      () => reject(new Error('Startup wait has no deadline')),
      1000,
    );
  });
  // The wait counts the ticks of its time: all of them pass at once.
  Reflect.set(
    globalThis,
    'setInterval',
    (callback: () => void, tickMs: number) => {
      queueMicrotask(() => {
        for (let ms = 0; ms < 20_000; ms += tickMs) callback();
      });
      return 0;
    },
  );
  try {
    await assertRejects(
      () =>
        Promise.race([
          waitForStoredPublication({
            entered: entered.promise,
            release() {
              events.push('release');
            },
            server: {
              shutdown() {
                events.push('shutdown');
                return Promise.resolve();
              },
            },
          }),
          fallback,
        ]),
      DOMException,
      'startup-scan catalog publication',
    );
    assertEquals(events, ['release', 'shutdown']);
  } finally {
    Reflect.set(globalThis, 'setInterval', original);
    clearTimeout(watchdog);
  }
});

Deno.test('startup publication cleanup errors do not hide the original failure', async () => {
  const failure = new Error('Publication failed');
  const cleanup = new Error('Shutdown failed');
  const error = await assertRejects(() =>
    waitForStoredPublication({
      entered: Promise.withResolvers<void>().promise,
      release() {},
      server: {
        shutdown() {
          return Promise.reject(cleanup);
        },
      },
    }, () => Promise.reject(failure)), AggregateError);
  assertEquals(error.errors, [failure, cleanup]);
});
