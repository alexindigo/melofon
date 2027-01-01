import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from '@std/assert';
import { createHttpRequests } from '../src/http-requests.ts';
import { createPodcastFiles } from '../src/podcast-files.ts';
import {
  ownResponseBody,
  ResponseBodyCleanupError,
} from '../src/response-body.ts';

Deno.test('HTTP close joins admitted mutation, late body cleanup and transport', async () => {
  const mutation = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  let committed = false;
  let ended = false;
  let seenSignal: AbortSignal | undefined;
  const info = { completed: completed.promise };
  const requests = createHttpRequests(
    async function handler(request, received) {
      assertEquals(received, info);
      seenSignal = request.signal;
      assertEquals(await request.text(), 'mutation');
      await mutation.promise;
      committed = true;
      return new Response(
        new ReadableStream({
          async cancel() {
            canceled.resolve();
            await cleanup.promise;
          },
        }),
      );
    },
  );
  const response = requests.handle(
    new Request('http://melofon.home/', {
      method: 'POST',
      body: 'mutation',
    }),
    info,
  );
  const closing = requests.close().then(() => ended = true);
  assertEquals(seenSignal?.aborted, true);
  await assertRejects(() =>
    requests.handle(new Request('http://melofon.home/'))
  );
  assertEquals(committed, false);
  assertEquals(ended, false);
  mutation.resolve();
  await response;
  await canceled.promise;
  assertEquals(committed, true);
  assertEquals(ended, false);
  cleanup.resolve();
  await Promise.resolve();
  assertEquals(ended, false);
  completed.resolve();
  await closing;
});

Deno.test('HTTP headers do not wait for body cleanup and failed release stays failed', async () => {
  const cleanup = new Error('cleanup failed');
  const requests = createHttpRequests(function handler() {
    return new Response(
      new ReadableStream({
        cancel() {
          throw cleanup;
        },
      }),
    );
  });
  const response = await requests.handle(new Request('http://melofon.home/'));
  assertEquals(response.status, 200);
  for (let attempt = 0; attempt < 2; attempt++) {
    const failure = await assertRejects(() => requests.close(), AggregateError);
    assertEquals(failure.errors.length, 1);
    assertEquals(failure.errors[0] instanceof ResponseBodyCleanupError, true);
    assertEquals(failure.errors[0].cleanupErrors, [cleanup]);
  }
});

for (const owners of [1, 2]) {
  Deno.test(`HTTP delivery failure through ${owners} body owners does not poison clean release`, async () => {
    const producer = new Error('producer failed');
    let cleaned = 0;
    let stream = new ReadableStream<Uint8Array>({
      pull() {
        throw producer;
      },
    }, { highWaterMark: 0 });
    for (let index = 0; index < owners; index++) {
      stream = ownResponseBody(stream, function cleanup() {
        cleaned++;
      }).stream;
    }
    const requests = createHttpRequests(function handler() {
      return new Response(stream);
    });
    const response = await requests.handle(new Request('http://melofon.home/'));
    const failure = await assertRejects(() => response.arrayBuffer());
    assertStrictEquals(failure, producer);
    await requests.close();
    assertEquals(cleaned, owners);
    await requests.close();
  });
}

Deno.test('HTTP reports a producer plus nested cleanup failure before shutdown', async () => {
  const producer = new Error('producer failed');
  const cleanup = new Error('cleanup failed');
  const inner = ownResponseBody(
    new ReadableStream<Uint8Array>({
      pull() {
        throw producer;
      },
    }, { highWaterMark: 0 }),
    function failCleanup() {
      throw cleanup;
    },
  );
  const outer = ownResponseBody(inner.stream);
  const reported: unknown[] = [];
  const requests = createHttpRequests(function handler() {
    return new Response(outer.stream);
  }, (error: unknown) => reported.push(error));
  const response = await requests.handle(new Request('http://melofon.home/'));
  const delivered = await assertRejects(
    () => response.arrayBuffer(),
    ResponseBodyCleanupError,
  );
  assertStrictEquals(delivered.originalFailure?.error, producer);
  assertEquals(delivered.cleanupErrors, [cleanup]);
  await requests.close();
  assertEquals(reported, [delivered]);
});

Deno.test('HTTP shutdown succeeds after reconciliation retries a retired podcast unlink', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-http-retirement-' });
  const files = createPodcastFiles(dir);
  const channel = `podcast-${crypto.randomUUID()}`;
  const episode = `episode-${crypto.randomUUID()}`;
  const remove = Deno.remove;
  try {
    const path = await files.publicationPath(channel, episode, 'mp3');
    await Deno.writeTextFile(path, 'retired audio');
    const lease = await files.acquire(channel, episode, path);
    assert(lease);
    await files.deleteEpisode(channel, episode, path);
    const unlinkError = new Error('transient unlink failure');
    Deno.remove = function removeWithFailure(target, options) {
      if (target === path) return Promise.reject(unlinkError);
      return remove(target, options);
    };
    const failures: ResponseBodyCleanupError[] = [];
    const requests = createHttpRequests(function handler() {
      return new Response(
        ownResponseBody(
          new ReadableStream({ start: (controller) => controller.close() }),
          lease.release,
        ).stream,
      );
    }, (error: ResponseBodyCleanupError) => failures.push(error));
    const response = await requests.handle(new Request('http://melofon.home/'));
    const failure = await assertRejects(
      () => response.arrayBuffer(),
      ResponseBodyCleanupError,
    );
    assertEquals(failure.cleanupErrors, [unlinkError]);
    const reportedBeforeShutdown = failures.slice();
    assertEquals(await Deno.readTextFile(path), 'retired audio');
    Deno.remove = remove;
    await files.reconcile(channel, episode, null);
    await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
    await requests.close();
    assertEquals(reportedBeforeShutdown, [failure]);
  } finally {
    Deno.remove = remove;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('an answer for a client which has gone is no error, and its body is released', async () => {
  const errors: unknown[] = [];
  let released = 0;
  const answers: Record<string, (request: Request) => Response> = {
    late: () =>
      new Response(
        new ReadableStream({
          cancel: () => void released++,
        }),
      ),
    aborted: (request) => {
      request.signal.throwIfAborted();
      return new Response();
    },
    broken: () => {
      throw new Error('broken');
    },
  };
  const asked = Promise.withResolvers<void>();
  let waiting = 0;
  const noticed = Promise.withResolvers<void>();
  const requests = createHttpRequests(async (request) => {
    const answer = answers[new URL(request.url).pathname.slice(1)];
    if (++waiting === 3) asked.resolve();
    await new Promise((resolve) =>
      request.signal.addEventListener('abort', resolve, { once: true })
    );
    if (--waiting === 0) noticed.resolve();
    return answer(request);
  });
  const server = Deno.serve({
    port: 0,
    onListen() {},
    onError(error) {
      errors.push((error as Error).message);
      return new Response(null, { status: 500 });
    },
  }, requests.handle);
  try {
    const client = new AbortController();
    const calls = Object.keys(answers).map((name) =>
      assertRejects(() =>
        fetch(`http://127.0.0.1:${server.addr.port}/${name}`, {
          signal: client.signal,
        })
      )
    );
    await asked.promise;
    client.abort();
    await Promise.all(calls);
    await noticed.promise;
  } finally {
    await requests.close();
    await server.shutdown();
  }
  // What breaks for another reason is still told.
  assertEquals(errors, ['broken']);
  assertEquals(released, 1);
});
