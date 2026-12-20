import { assertEquals, assertRejects } from '@std/assert';
import { browserIngress, browserTestsIgnored } from './helpers/browser.ts';

async function unfinishedResponse(check: () => void) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-ingress-' });
  const bytes = new Uint8Array([42]);
  const connection = new AbortController();
  try {
    const upstream = Deno.serve({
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
    try {
      const stop = await browserIngress(
        `http://127.0.0.1:${upstream.addr.port}`,
        root,
      );
      try {
        const reply = await fetch('http://melofon.home/', {
          signal: connection.signal,
        });
        const body = reply.body!.getReader();
        assertEquals((await body.read()).value, bytes);
        check();
      } finally {
        await stop();
      }
    } finally {
      connection.abort();
      await upstream.shutdown();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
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
