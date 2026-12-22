import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  cleanupBrowserFixture,
} from './helpers/browser.ts';

async function unfinishedResponse(check: () => void) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-ingress-' });
  const bytes = new Uint8Array([42]);
  const connection = new AbortController();
  let upstream: Deno.HttpServer<Deno.NetAddr> | undefined;
  let ingress: BrowserIngress | undefined;
  try {
    upstream = Deno.serve({
      hostname: '127.0.0.1',
      port: 0,
      onListen() {},
    }, () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            // Leave the response open until the ingress stops.
          },
        }),
      ));
    ingress = await browserIngress(
      `http://127.0.0.1:${upstream.addr.port}`,
      root,
    );
    const reply = await fetch('http://melofon.home/', {
      signal: connection.signal,
    });
    const body = reply.body!.getReader();
    assertEquals((await body.read()).value, bytes);
    check();
  } finally {
    try {
      await cleanupBrowserFixture(root, ingress);
    } finally {
      connection.abort();
      await upstream?.shutdown();
    }
  }
}

async function assertIngressStopped() {
  await assertRejects(async () => {
    const unexpected = await Deno.connect({
      hostname: 'melofon.home',
      port: 80,
    });
    unexpected.close();
  }, Deno.errors.ConnectionRefused);
}

const ignore = await browserTestsIgnored();

Deno.test({
  name: 'browser fixture stops its ingress with an unfinished response',
  ignore,
  async fn() {
    await unfinishedResponse(() => {});
    await assertIngressStopped();
  },
});

Deno.test({
  name: 'browser fixture stops its ingress when an assertion fails',
  ignore,
  async fn() {
    await assertRejects(
      () => unfinishedResponse(() => assertEquals(1, 2, 'forced assertion')),
      Error,
      'forced assertion',
    );
    await assertIngressStopped();
  },
});

Deno.test({
  name: 'browser fixture removes data after a failed stop of an exited ingress',
  ignore,
  async fn() {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-ingress-' });
    try {
      const ingress = await browserIngress('http://127.0.0.1:1', root);
      // An independent shutdown leaves the fixture with no nginx to stop.
      await ingress.stop();
      await ingress.waitForExit();
      const releaseError = new Error('a different teardown step failed');
      const failure = await assertRejects(
        () =>
          cleanupBrowserFixture(root, ingress, () => {
            throw releaseError;
          }),
        AggregateError,
      );
      assertEquals(failure.errors.length, 2);
      assertEquals(failure.errors[0], releaseError);
      assert(String(failure.errors[1]).includes('No owned nginx to stop'));
      await assertRejects(() => Deno.stat(root), Deno.errors.NotFound);
      await assertIngressStopped();
    } finally {
      await Deno.remove(root, { recursive: true }).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
    }
  },
});

Deno.test({
  name:
    'browser fixture retains data when an unrelated PID replaces its live ingress PID',
  ignore,
  async fn() {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-ingress-' });
    const ingress = await browserIngress('http://127.0.0.1:1', root);
    const pidFile = `${root}/nginx.pid`;
    const saved = `${pidFile}.owned`;
    const unrelated = new Deno.Command('cat', {
      stdin: 'piped',
      stdout: 'null',
    }).spawn();
    await Deno.rename(pidFile, saved);
    try {
      await Deno.writeTextFile(pidFile, `${unrelated.pid}\n`);
      const failure = await assertRejects(
        () => cleanupBrowserFixture(root, ingress),
        AggregateError,
      );
      assertEquals(failure.errors.length, 2);
      assert(String(failure.errors[0]).includes('No owned nginx to stop'));
      assert(String(failure.errors[1]).includes('is still running'));
      assert((await Deno.stat(root)).isDirectory);
    } finally {
      await unrelated.stdin.close();
      const result = await unrelated.status;
      await Deno.rename(saved, pidFile);
      await cleanupBrowserFixture(root, ingress);
      assert(
        result.success,
        'ingress cleanup did not signal the unrelated child',
      );
    }
    await assertIngressStopped();
  },
});
