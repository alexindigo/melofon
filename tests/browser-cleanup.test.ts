import { assertEquals, assertRejects } from '@std/assert';
import { closeBrowserIngress } from './helpers/browser.ts';

Deno.test('browser cleanup stops ingress even if Chromium close rejects', async () => {
  const calls: string[] = [];
  await assertRejects(
    () =>
      closeBrowserIngress({
        async close() {
          await Promise.resolve();
          calls.push('close');
          throw new Error('Chromium close failed');
        },
      }, () => {
        calls.push('stop ingress');
        return Promise.resolve();
      }),
    Error,
    'Chromium close failed',
  );
  assertEquals(calls, ['close', 'stop ingress']);
});
