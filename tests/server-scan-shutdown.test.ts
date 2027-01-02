import { assertEquals } from '@std/assert';
import { processOutput } from './helpers/fixture-process.ts';

Deno.test('production shutdown joins the scan before closing its store', async () => {
  const child = await processOutput((signal) =>
    new Deno.Command(Deno.execPath(), {
      args: [
        'test',
        '--frozen',
        '--cached-only',
        '--node-modules-dir=manual',
        '--allow-all',
        'tests/fixtures/shutdown-scan-consumer.ts',
      ],
      stdout: 'piped',
      stderr: 'piped',
      signal,
    }).output()
  );
  assertEquals(
    child.code,
    0,
    new TextDecoder().decode(child.stdout) +
      new TextDecoder().decode(child.stderr),
  );
});
