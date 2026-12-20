import { assertEquals, assertRejects } from '@std/assert';
import { browserIngress, browserTestsIgnored } from './helpers/browser.ts';

Deno.test({
  name: 'browser fixture stops its ingress with an unfinished response',
  ignore: await browserTestsIgnored(),
  async fn() {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-ingress-' });
    const bytes = new Uint8Array([42]);
    const connection = new AbortController();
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
      const reply = await fetch('http://127.0.0.1/', {
        signal: connection.signal,
      });
      const body = reply.body!.getReader();
      assertEquals((await body.read()).value, bytes);
      await stop();
      await assertRejects(
        () => Deno.connect({ hostname: '127.0.0.1', port: 80 }),
        Deno.errors.ConnectionRefused,
      );
    } finally {
      connection.abort();
      await upstream.shutdown();
    }
    await Deno.remove(root, { recursive: true });
  },
});
