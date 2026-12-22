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
    const proxy = ingress = browserIngress(
      `http://127.0.0.1:${upstream.addr.port}`,
      root,
    );
    await proxy.start();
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
  name:
    'browser fixture retains ingress ownership after a failed process identity read',
  ignore,
  async fn() {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-ingress-' });
    const read = Deno.readTextFile;
    const failure = new Error('forced process identity read failure');
    const ingress = browserIngress('http://127.0.0.1:1', root);
    try {
      try {
        Deno.readTextFile = (path, options) => {
          if (String(path).startsWith('/proc/')) return Promise.reject(failure);
          return read(path, options);
        };
        assertEquals(
          await assertRejects(() => ingress.start(), Error, failure.message),
          failure,
        );
        const connection = await Deno.connect({
          hostname: 'melofon.home',
          port: 80,
        });
        connection.close();
        const cleanup = await assertRejects(
          () => cleanupBrowserFixture(root, ingress),
          Error,
          'Cannot verify nginx exit',
        );
        assertEquals(cleanup.cause, failure);
        assert((await Deno.stat(root)).isDirectory);
      } finally {
        Deno.readTextFile = read;
      }
    } finally {
      await cleanUpInjectedFailure(root);
    }
  },
});

// Fault injection leaves the exact private nginx fixture to the test.
async function cleanUpInjectedFailure(root: string) {
  const config = `${root}/nginx.conf`;
  try {
    await Deno.stat(config);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  const result = await new Deno.Command('sudo', {
    args: ['-n', 'nginx', '-p', root, '-c', config, '-s', 'stop'],
  }).output();
  assert(result.success, new TextDecoder().decode(result.stderr));
  await waitForIngressStopped();
  await Deno.remove(root, { recursive: true });
}

async function waitForIngressStopped() {
  const deadline = Date.now() + 5000;
  while (true) {
    try {
      const connection = await Deno.connect({
        hostname: 'melofon.home',
        port: 80,
      });
      connection.close();
    } catch (error) {
      if (error instanceof Deno.errors.ConnectionRefused) return;
      throw error;
    }
    assert(Date.now() < deadline, 'forced failure fixture did not stop');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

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
    const ingress = browserIngress('http://127.0.0.1:1', root);
    try {
      await ingress.start();
      // An independent shutdown leaves the fixture with no nginx to stop.
      await ingress.stop();
      await ingress.waitForExit();
    } catch (error) {
      await cleanupBrowserFixture(root, ingress);
      throw error;
    }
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
  },
});

async function closeUnrelatedChild(child: Deno.ChildProcess) {
  await child.stdin.close();
  assert(
    (await child.status).success,
    'ingress cleanup did not signal the unrelated child',
  );
}

Deno.test({
  name:
    'browser fixture retains data when an unrelated PID replaces its live ingress PID',
  ignore,
  async fn() {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-ingress-' });
    const ingress = browserIngress('http://127.0.0.1:1', root);
    const pidFile = `${root}/nginx.pid`;
    const saved = `${pidFile}.owned`;
    let unrelated: Deno.ChildProcess | undefined;
    let savedPid = false;
    async function restorePid() {
      if (savedPid) await Deno.rename(saved, pidFile);
    }
    try {
      await ingress.start();
      unrelated = new Deno.Command('cat', {
        stdin: 'piped',
        stdout: 'null',
      }).spawn();
      await Deno.rename(pidFile, saved);
      savedPid = true;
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
      await cleanupBrowserFixture(
        root,
        ingress,
        restorePid,
        () => unrelated && closeUnrelatedChild(unrelated),
      );
    }
    await assertIngressStopped();
  },
});
