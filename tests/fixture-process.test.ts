import { assertEquals, assertRejects } from '@std/assert';
import { denoProcess } from './helpers/fixture-process.ts';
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

Deno.test('the lookup wait outlasts a host that stands still', async () => {
  let checks = 0;
  await eventually(() => {
    const start = performance.now();
    if (!checks++) { while (performance.now() - start < 400); }
    return checks > 2;
  }, 200);
  assertEquals(checks, 3);
});
