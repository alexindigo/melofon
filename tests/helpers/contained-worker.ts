import { fileURLToPath } from 'node:url';
import { assert } from '@std/assert';

const guard = 'MELOFON_CONTAINED_WORKER_TEST';

export class ContainedWorkerTestError extends Error {
  constructor(
    message: string,
    readonly pid: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(`${message}\n${stdout}${stderr}`);
  }
}

async function killAndJoin(child: Deno.ChildProcess) {
  try {
    child.kill('SIGKILL');
  } catch (error) {
    // Its status may already have joined exit. Deno then reports its closed
    // process handle as TypeError rather than an OS NotFound error.
    if (
      !(error instanceof Deno.errors.NotFound) &&
      !(error instanceof TypeError &&
        error.message === 'Child process has already terminated')
    ) throw error;
  } finally {
    await child.status;
  }
}

async function readText(
  stream: ReadableStream<Uint8Array>,
  onText?: (text: string) => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    onText?.(text);
  }
  return text + decoder.decode();
}

/** A Deno test's settled promises do not prove its synchronous Worker exited.
 * Own an OS process for exactly one registration, then join its exit on every
 * path. The deadline is a hang guard, not a performance assertion. `hangsAfter`
 * is what a test prints before it hangs for good: nobody waits for it then. */
export async function runContainedWorkerTest(
  module: string,
  name: string,
  { timeoutMs = 60_000, hangsAfter }: {
    timeoutMs?: number;
    hangsAfter?: string;
  } = {},
) {
  const filter = `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'test',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=manual',
      '-A',
      '--filter',
      `/${filter}/`,
      fileURLToPath(module),
    ],
    env: { [guard]: JSON.stringify([module, name]) },
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  const hung = Promise.withResolvers<void>();
  let timedOut = false;
  const giveUp = () => {
    timedOut = true;
    hung.resolve();
  };
  const output = Promise.all([
    readText(child.stdout, (text) => {
      if (hangsAfter !== undefined && text.includes(hangsAfter)) giveUp();
    }),
    readText(child.stderr),
    child.status,
  ]);
  const timer = setTimeout(giveUp, timeoutMs);
  try {
    await Promise.race([output, hung.promise]);
  } finally {
    clearTimeout(timer);
    await killAndJoin(child);
  }
  const [stdout, stderr, { success }] = await output;
  if (timedOut || !success) {
    throw new ContainedWorkerTestError(
      timedOut
        ? `Contained Worker test timed out: ${name}`
        : `Child test failed: ${name}`,
      child.pid,
      stdout,
      stderr,
    );
  }
  assert(
    /\b1 passed\b.*\b0 failed\b/.test(stdout),
    `Expected exactly one contained test: ${name}\n${stdout}${stderr}`,
  );
  return { pid: child.pid, stdout, stderr };
}

export function containedWorkerTests(module: string) {
  return function containedWorkerTest(
    name: string,
    fn: (t: Deno.TestContext) => void | Promise<void>,
  ) {
    Deno.test(name, async (t) => {
      if (Deno.env.get(guard) === JSON.stringify([module, name])) {
        await fn(t);
        return;
      }
      const { stdout, stderr } = await runContainedWorkerTest(module, name);
      // Keep the original child's reporter, assertion diagnostics and output visible.
      console.log(stdout);
      if (stderr) console.error(stderr);
    });
  };
}
