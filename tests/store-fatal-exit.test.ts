import { assertEquals, assertStringIncludes } from '@std/assert';

for (
  const [kind, scenario] of [
    ['error', 'an uncaught exception'],
    ['rejection', 'an unhandled rejection'],
    ['startup', 'an uncaught exception during startup'],
  ]
) {
  Deno.test(`server drains and closes DuckDB before exiting on ${scenario}`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'store-fatal-exit-' });
    try {
      // Use the test subprocess: Deno tears down its failing test isolate
      // while the native read is still active if Melofon doesn't own the exit.
      const { code, signal, stdout, stderr } = await new Deno.Command(
        Deno.execPath(),
        {
          args: [
            'test',
            '--frozen',
            '--cached-only',
            '--node-modules-dir=manual',
            '--no-check',
            '--allow-env',
            '--allow-ffi',
            '--allow-net',
            '--allow-read',
            '--allow-sys',
            '--allow-write',
            'tests/fixtures/store-fatal-exit.ts',
            '--',
            kind,
            dir,
          ],
          stdout: 'piped',
          stderr: 'piped',
          signal: AbortSignal.timeout(60_000),
        },
      ).output();
      const text = new TextDecoder();
      const output = text.decode(stdout) + text.decode(stderr);
      assertStringIncludes(output, 'probe: store open');
      assertEquals({ code, signal }, { code: 1, signal: null }, output);
      assertStringIncludes(output, 'store fatal exit probe');
      assertEquals(
        output.match(/probe: (read completed|store closed)/g),
        ['probe: read completed', 'probe: store closed'],
        output,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
