import { assertEquals } from '@std/assert';
import { processOutput } from './helpers/fixture-process.ts';

Deno.test('production startup rolls back every acquired child and shutdown ends HTTP before dependencies', async () => {
  const child = await processOutput(
    (signal) =>
      new Deno.Command(Deno.execPath(), {
        args: [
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
          'tests/fixtures/startup-release-consumer.ts',
        ],
        stdout: 'piped',
        stderr: 'piped',
        signal,
      }).output(),
    300_000,
  );
  assertEquals(
    child.code,
    0,
    new TextDecoder().decode(child.stdout) +
      new TextDecoder().decode(child.stderr),
  );
});
