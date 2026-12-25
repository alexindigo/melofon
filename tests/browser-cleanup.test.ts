import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  browserCommand,
  cleanupBrowserFixture,
  isProcessGone,
} from './helpers/browser.ts';
import { waitForBrowser } from './helpers/browser-wait.ts';

Deno.test('a browser step waiting for a missing request fails by name', async () => {
  const request = Promise.withResolvers<void>();
  const description = 'GET /episode.mp3 to reach the fixture';
  // Keep the regression itself bounded if the guard is removed.
  const watchdog = setTimeout(
    () => request.reject(new Error('Regression watchdog expired')),
    500,
  );
  try {
    await assertRejects(
      () => waitForBrowser(description, request.promise, 10),
      Error,
      `Browser timeout waiting for ${description}`,
    );
  } finally {
    clearTimeout(watchdog);
  }
});

Deno.test('browser fixture commands reap a timed-out child that ignores SIGTERM', async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-command-' });
  const pidFile = `${root}/child.pid`;
  const child = `
    Deno.addSignalListener('SIGTERM', () => {});
    Deno.writeTextFileSync(${JSON.stringify(pidFile)}, String(Deno.pid));
    setTimeout(() => Deno.exit(0), 35_000);
  `;
  try {
    await assertRejects(
      () =>
        browserCommand(Deno.execPath(), ['eval', child], {
          root,
          timeoutMs: 2_000,
        }),
      DOMException,
      'Browser timeout waiting for',
    );
    const pid = Number(await Deno.readTextFile(pidFile));
    await assertRejects(() => Deno.stat(`/proc/${pid}`), Deno.errors.NotFound);
  } finally {
    await cleanupBrowserFixture(root, undefined);
  }
});

Deno.test('a process that exits between opening and reading its stat is gone', async () => {
  const child = new Deno.Command('cat', { stdin: 'piped' }).spawn();
  const path = `/proc/${child.pid}/stat`;
  using stat = await Deno.open(path);
  await child.stdin.close();
  await child.status;
  const duringRead = await assertRejects(() => stat.read(new Uint8Array(1)));
  assert(!(duringRead instanceof Deno.errors.NotFound));
  assert(isProcessGone(duringRead));
  assert(isProcessGone(await assertRejects(() => Deno.readTextFile(path))));
  assert(!isProcessGone(new Deno.errors.PermissionDenied('stat')));
  assert(!isProcessGone(new Error('Too many open files (os error 24)')));
});

Deno.test('browser cleanup stops ingress even if Chromium close rejects', async () => {
  const calls: string[] = [];
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-cleanup-' });
  await assertRejects(
    () =>
      cleanupBrowserFixture(root, {
        stop() {
          calls.push('stop ingress');
          return Promise.resolve();
        },
        waitForExit() {
          calls.push('verify ingress exit');
          return Promise.resolve();
        },
      }, async () => {
        await Promise.resolve();
        calls.push('close');
        throw new Error('Chromium close failed');
      }),
    Error,
    'Chromium close failed',
  );
  assertEquals(calls, ['close', 'stop ingress', 'verify ingress exit']);
  await assertRejects(() => Deno.stat(root), Deno.errors.NotFound);
});
