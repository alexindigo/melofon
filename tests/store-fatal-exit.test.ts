import { assert, assertEquals, assertStringIncludes } from '@std/assert';

async function readFatalExit(command: Deno.Command) {
  await using child = command.spawn();
  let expired = false;
  const deadline = setTimeout(function stopUnresponsiveChild() {
    expired = true;
    // Deno's command signal sends SIGTERM, which would start a real shutdown.
    try {
      child.kill('SIGKILL');
    } catch {
      // The child may have exited while its pipes were still being drained.
    }
  }, 60_000);
  try {
    const output = await child.output();
    assert(!expired, 'Fatal-exit subprocess exceeded its deadline');
    return output;
  } finally {
    clearTimeout(deadline);
  }
}

for (
  const [kind, name] of [
    [
      'error',
      'drains and closes DuckDB before exiting on an uncaught exception',
    ],
    [
      'rejection',
      'drains and closes DuckDB before exiting on an unhandled rejection',
    ],
    [
      'startup',
      'drains and closes DuckDB before exiting on an uncaught exception during startup',
    ],
    [
      'stuck-release',
      'exits and reports the pending release if store close stalls',
    ],
  ]
) {
  Deno.test(`server ${name}`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'store-fatal-exit-' });
    try {
      // Use the test subprocess: Deno tears down its failing test isolate
      // while the native read is still active if Melofon doesn't own the exit.
      const { code, signal, stdout, stderr } = await readFatalExit(
        new Deno.Command(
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
          },
        ),
      );
      const text = new TextDecoder();
      const output = text.decode(stdout) + text.decode(stderr);
      assertStringIncludes(output, 'probe: store open');
      assertEquals({ code, signal }, { code: 1, signal: null }, output);
      assertStringIncludes(output, 'store fatal exit probe');
      const deadline = output.split('\n').find((line) =>
        line.includes('event=fatal_shutdown_timeout ')
      );
      if (kind === 'stuck-release') {
        assertStringIncludes(output, 'probe: store close held');
        assert(deadline, output);
        assertStringIncludes(deadline, '\\"store\\"');
      } else {
        assertEquals(deadline, undefined, output);
        assertEquals(
          output.match(/probe: (read completed|store closed)/g),
          ['probe: read completed', 'probe: store closed'],
          output,
        );
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
