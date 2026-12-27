import { assertEquals } from '@std/assert';
import { denoProcess } from './helpers/fixture-process.ts';

for (
  const mode of ['direct-recovery', 'signal-recovery', 'signal-exhaustion']
) {
  Deno.test(`production shutdown retries retained batches before store close and exit: ${mode}`, async () => {
    const { code, output } = await denoProcess([
      'test',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=manual',
      '--allow-net',
      '--allow-env',
      '--allow-read',
      '--allow-write',
      '--allow-ffi',
      '--allow-sys',
      '--allow-run',
      'tests/fixtures/shutdown-persistence-consumer.ts',
      '--',
      mode,
    ]);
    assertEquals(code, 0, output);
  });
}

Deno.test('production shutdown releases native logging, report expiry and the store after player close fails', async () => {
  const { code, output } = await denoProcess([
    'test',
    '--frozen',
    '--cached-only',
    '--node-modules-dir=manual',
    '--allow-net',
    '--allow-env',
    '--allow-read',
    '--allow-write',
    '--allow-ffi',
    '--allow-sys',
    '--allow-run',
    'tests/fixtures/shutdown-consumer.ts',
  ]);
  assertEquals(code, 0, output);
});
