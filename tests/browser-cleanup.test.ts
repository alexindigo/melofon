import { assertEquals, assertRejects } from '@std/assert';
import { cleanupBrowserFixture } from './helpers/browser.ts';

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
