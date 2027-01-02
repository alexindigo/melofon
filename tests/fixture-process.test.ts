import { assertEquals, assertRejects } from '@std/assert';
import { isProcessGone } from './helpers/browser.ts';
import { denoProcess, processOutput } from './helpers/fixture-process.ts';
import { eventually } from './helpers/lookup.ts';

const evaluate = (code: string) => [
  'eval',
  '--frozen',
  '--cached-only',
  '--node-modules-dir=manual',
  code,
];

Deno.test('a fixture process reports its exit code and all it printed', async () => {
  assertEquals(
    await denoProcess(evaluate(
      `console.log('out'); console.error('err'); Deno.exit(3);`,
    )),
    { code: 3, output: 'out\nerr\n' },
  );
});

Deno.test('a fixture process that hangs is ended, not asked to stop, and shows its output', async () => {
  const error = await assertRejects(
    () =>
      denoProcess(
        evaluate(`
          Deno.addSignalListener('SIGTERM', () => {
            console.log('asked to stop');
            Deno.exit(0);
          });
          console.log('started');
          setInterval(() => {}, 1000);
        `),
        5000,
      ),
    Error,
    'still runs after 5000 ms',
  );
  assertEquals(error.message.split('\n').slice(1).join('\n').trim(), 'started');
});

Deno.test('a process that has to end by itself and does not is the failure, even if it then reports success', async () => {
  await assertRejects(
    () =>
      processOutput(
        (signal) =>
          new Deno.Command(Deno.execPath(), {
            args: evaluate(`
              Deno.addSignalListener('SIGTERM', () => Deno.exit(0));
              console.log('started');
              setInterval(() => {}, 1000);
            `),
            stdout: 'piped',
            stderr: 'piped',
            signal,
          }).output(),
        5000,
      ),
    Error,
    'the process still ran after 5000 ms\nstarted',
  );
});

Deno.test('the lookup wait ends when the outcome never comes or the check never answers', async () => {
  for (const check of [() => false, () => new Promise<boolean>(() => {})]) {
    await assertRejects(
      () => eventually(check, 200),
      Error,
      'Timed out waiting for lookup outcome',
    );
  }
  await assertRejects(
    () => eventually(() => Promise.reject(new Error('check failed')), 200),
    Error,
    'check failed',
  );
});

function processRunning(pid: number) {
  try {
    return !Deno.readTextFileSync(`/proc/${pid}/stat`).split(') ')[1]
      .startsWith('Z');
  } catch (error) {
    if (isProcessGone(error)) return false;
    throw error;
  }
}

Deno.test('an outer fixture guard also ends its hung nested probe', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'nested-fixture-' });
  const pidFile = `${dir}/probe-pid`;
  let pid: number | undefined;
  try {
    const probe = `await Deno.writeTextFile(${
      JSON.stringify(pidFile)
    }, String(Deno.pid));
      setInterval(() => {}, 1000);`;
    await assertRejects(
      () =>
        denoProcess(
          evaluate(`
        import { denoProcess } from './tests/helpers/fixture-process.ts';
        await denoProcess(${JSON.stringify(evaluate(probe))});
      `),
          5000,
        ),
      Error,
      'still runs after 5000 ms',
    );
    pid = Number(await Deno.readTextFile(pidFile));
    await eventually(() => !processRunning(pid!), 2000);
    assertEquals(processRunning(pid), false);
  } finally {
    if (pid === undefined) {
      try {
        pid = Number(await Deno.readTextFile(pidFile));
      } catch { /* not started */ }
    }
    if (pid !== undefined && processRunning(pid)) {
      const command = await Deno.readTextFile(`/proc/${pid}/cmdline`);
      assertEquals(
        command.includes(pidFile),
        true,
        'only kill this owned probe',
      );
      Deno.kill(pid, 'SIGKILL');
    }
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('the lookup wait outlasts a host that stands still', async () => {
  let checks = 0;
  await eventually(() => {
    const start = performance.now();
    if (!checks++) { while (performance.now() - start < 400); }
    return checks > 2;
  }, 200);
  assertEquals(checks, 3);
});
