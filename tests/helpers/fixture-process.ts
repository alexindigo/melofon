/** Runs a test fixture, or a check of what it left behind, in a process of its
 * own. How long that takes, type check and start included, is up to the host. */
import { abortable } from '../../src/net-address.ts';
import { HANG_GUARD_MS, hangGuard, withinRunningTime } from './http.ts';
import { fileURLToPath } from 'node:url';

/** The output of a process which ends by itself. If the signal has to end it,
 * that is the failure, with what the process had printed. */
export async function processOutput(
  run: (signal: AbortSignal) => Promise<Deno.CommandOutput>,
  guardMs = HANG_GUARD_MS,
): Promise<Deno.CommandOutput> {
  const guard = hangGuard(guardMs);
  const output = await run(guard);
  // A server takes the signal as an ordinary stop and even reports success.
  if (!guard.aborted) return output;
  const text = new TextDecoder();
  throw new Error(
    `the process still ran after ${guardMs} ms\n${text.decode(output.stdout)}${
      text.decode(output.stderr)
    }`,
  );
}

export async function denoProcess(args: string[], guardMs = 300_000) {
  const child = new Deno.Command('python3', {
    args: [
      fileURLToPath(new URL('./fixture-parent.py', import.meta.url)),
      String(Deno.pid),
      Deno.execPath(),
      ...args,
    ],
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  // Drain both pipes so the child never blocks on a full buffer.
  const output = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then((parts) => parts.join(''));
  try {
    const { code } = await withinRunningTime(
      guardMs,
      (signal) => abortable(child.status, signal),
    );
    return { code, output: await output };
  } catch (cause) {
    // Not SIGTERM: a server takes that as an ordinary stop.
    child.kill('SIGKILL');
    await child.status;
    throw new Error(
      `the process still runs after ${guardMs} ms\n${await output}`,
      { cause },
    );
  }
}
