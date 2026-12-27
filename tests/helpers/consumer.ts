import { assertEquals } from '@std/assert';

/** In a process of its own: the fixture owns the server's signals. */
export async function consumer(file: string) {
  const child = await new Deno.Command(Deno.execPath(), {
    args: [
      'test',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=manual',
      '--allow-all',
      `tests/fixtures/${file}`,
    ],
    stdout: 'piped',
    stderr: 'piped',
    signal: AbortSignal.timeout(300_000),
  }).output();
  assertEquals(
    child.code,
    0,
    new TextDecoder().decode(child.stdout) +
      new TextDecoder().decode(child.stderr),
  );
}
