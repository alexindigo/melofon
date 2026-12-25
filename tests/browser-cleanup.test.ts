import { assertEquals, assertRejects } from '@std/assert';
import { cleanupBrowserFixture } from './helpers/browser.ts';
import { waitForBrowser } from './helpers/browser-wait.ts';

Deno.test('a browser step waiting for a missing request fails by name', async () => {
  const request = Promise.withResolvers<void>();
  const description = 'GET /episode.mp3 to reach the fixture';
  // Keep the regression itself bounded if the guard is removed.
  const watchdog = setTimeout(
    () => request.reject(new Error('Regression watchdog expired')),
    500,
  );
  try {
    await assertRejects(
      () => waitForBrowser(description, request.promise, 10),
      Error,
      `Browser timeout waiting for ${description}`,
    );
  } finally {
    clearTimeout(watchdog);
  }
});

Deno.test('browser cleanup stops ingress even if Chromium close rejects', async () => {
  const calls: string[] = [];
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-cleanup-' });
  await assertRejects(
    () =>
      cleanupBrowserFixture(root, {
        stop() {
          calls.push('stop ingress');
          return Promise.resolve();
        },
        waitForExit() {
          calls.push('verify ingress exit');
          return Promise.resolve();
        },
      }, async () => {
        await Promise.resolve();
        calls.push('close');
        throw new Error('Chromium close failed');
      }),
    Error,
    'Chromium close failed',
  );
  assertEquals(calls, ['close', 'stop ingress', 'verify ingress exit']);
  await assertRejects(() => Deno.stat(root), Deno.errors.NotFound);
});
