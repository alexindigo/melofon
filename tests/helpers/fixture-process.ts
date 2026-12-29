/** Runs a test fixture, or a check of what it left behind, in a process of its
 * own. How long that takes, type check and start included, is up to the host. */
import { abortable } from '../../src/net-address.ts';
import { withinRunningTime } from './http.ts';
import { fileURLToPath } from 'node:url';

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
