import { pathToFileURL } from 'node:url';
import { assert, assertRejects } from '@std/assert';
import {
  ContainedWorkerTestError,
  runContainedWorkerTest,
} from './helpers/contained-worker.ts';

async function fixture(run: (module: string) => Promise<void>) {
  const directory = await Deno.makeTempDir({ prefix: 'contained worker #' });
  const path = `${directory}/fixture.test.ts`;
  await Deno.writeTextFile(
    path,
    `import { assertEquals } from '@std/assert';
import { containedWorkerTests } from ${
      JSON.stringify(
        new URL('./helpers/contained-worker.ts', import.meta.url).href,
      )
    };
const containedTest = containedWorkerTests(import.meta.url);
async function spinningWorker() {
  const code = 'postMessage("started"); while (true) {}';
  const worker = new Worker('data:application/javascript,' + encodeURIComponent(code), {type:'module'});
  await new Promise(resolve => worker.onmessage = resolve);
  worker.terminate();
}
containedTest('success [exact]', async () => {
  await spinningWorker();
  console.log('fixture stdout');
  console.error('fixture stderr');
});
containedTest('success [exact] must not also run', () => { throw Error('filter escaped incorrectly'); });
containedTest('failure', async () => {
  await spinningWorker();
  console.log('before failed assertion');
  assertEquals('actual', 'expected', 'fixture assertion failed');
});
containedTest('hang', async () => {
  await spinningWorker();
  console.log('before synchronous hang');
  while (true) {}
});
`,
  );
  try {
    await run(pathToFileURL(path).href);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

async function assertProcessExited(pid: number) {
  // The test route is Linux. Observe OS exit, not just Deno promise settlement.
  await assertRejects(() => Deno.stat(`/proc/${pid}`), Deno.errors.NotFound);
}

Deno.test('contained Worker test joins OS exit on success and filters exactly one registration', async () => {
  await fixture(async (module) => {
    const result = await runContainedWorkerTest(module, 'success [exact]');
    assert(result.stdout.includes('fixture stdout'));
    assert((result.stdout + result.stderr).includes('fixture stderr'));
    assert(!result.stdout.includes('filter escaped incorrectly'));
    await assertProcessExited(result.pid);
  });
});

Deno.test('contained Worker test propagates failed assertions and joins OS exit', async () => {
  await fixture(async (module) => {
    const error = await assertRejects(
      () => runContainedWorkerTest(module, 'failure'),
      ContainedWorkerTestError,
      'fixture assertion failed',
    );
    assert(error.stdout.includes('before failed assertion'));
    assert(error.stdout.includes('1 failed'));
    await assertProcessExited(error.pid);
  });
});

Deno.test('contained Worker test kills a synchronous hang and joins OS exit', async () => {
  await fixture(async (module) => {
    const error = await assertRejects(
      () =>
        runContainedWorkerTest(module, 'hang', {
          hangsAfter: 'before synchronous hang',
        }),
      ContainedWorkerTestError,
      'timed out',
    );
    assert(error.stdout.includes('before synchronous hang'));
    assert(!error.stderr.includes('error:'));
    await assertProcessExited(error.pid);
  });
});

Deno.test('contained Worker test ends a child which says nothing in time', async () => {
  await fixture(async (module) => {
    const error = await assertRejects(
      () => runContainedWorkerTest(module, 'hang', { timeoutMs: 1 }),
      ContainedWorkerTestError,
      'timed out',
    );
    await assertProcessExited(error.pid);
  });
});
