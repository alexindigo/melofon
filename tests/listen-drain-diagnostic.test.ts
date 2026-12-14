import { assertEquals, assertRejects } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { createListenManager } from '../src/listen-manager.ts';
import { createPortMapping } from '../src/binds.ts';
import { createReleaseSet } from '../src/releases.ts';
import { reservePorts } from './helpers/ports.ts';
import { openStore } from '../src/store/index.ts';
import { createState } from '../src/state.ts';
import { createMedia } from '../src/media.ts';
import { createStream } from '../src/stream.ts';

function heldResponseProducer(events: string[]) {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let finished = false;
  function release() {
    if (finished) return;
    finished = true;
    events.push('producer released');
    controller?.close();
  }
  function start(value: ReadableStreamDefaultController<Uint8Array>) {
    controller = value;
    controller.enqueue(new TextEncoder().encode('held response\n'));
    if (finished) controller.close();
  }
  function cancel() {
    finished = true;
    events.push('response canceled');
  }
  function response() {
    return new Response(new ReadableStream({ start, cancel }));
  }
  return { response, release };
}

async function drainListener(
  response: (request: Request) => Response | Promise<Response>,
  port: number,
  extra = false,
) {
  const core = await pathfinder({
    roots: ['tests/fixtures/held-response/'],
    app: { response },
  });
  return createListenManager({
    core,
    layers: () => [],
    mapping: createPortMapping({}),
    defaultPort: extra ? 0 : port,
    hostname: '0.0.0.0',
  });
}

async function awaitReleasePhase(work: Promise<unknown>, events: string[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function watchdog(_resolve: unknown, reject: (error: Error) => void) {
    timer = setTimeout(function stalledRelease() {
      reject(new Error(`release did not settle; phases: ${events.join(', ')}`));
    }, 5000);
  }
  try {
    await Promise.race([work, new Promise(watchdog)]);
  } finally {
    clearTimeout(timer);
  }
}

for (
  const { held, extra } of [
    { held: false, extra: false },
    { held: true, extra: false },
    { held: false, extra: true },
    { held: true, extra: true },
  ]
) {
  Deno.test(`R10 real ${extra ? 'extra' : 'default'} listener release phases with ${held ? 'held' : 'completed'} response`, async () => {
    using ports = reservePorts(1);
    const events: string[] = [];
    const producer = heldResponseProducer(events);
    const manager = await drainListener(
      producer.response,
      ports.ports[0],
      extra,
    );
    const releases = createReleaseSet();
    const laterPhase = Promise.withResolvers<void>();
    async function releaseListeners() {
      events.push('listeners entered');
      await manager.shutdown();
      events.push('listeners released');
    }
    function releaseMedia() {
      events.push('media entered');
      producer.release();
      laterPhase.resolve();
    }
    function releasePersistence() {
      events.push('persistence released');
    }
    // Same owners/order as server.ts: HTTP 0, media 40, persistence 70.
    releases.add('listeners', releaseListeners, 0);
    releases.add('media', releaseMedia, 40);
    releases.add('persistence', releasePersistence, 70);
    let client: Promise<string> | undefined;
    let closing: ReturnType<typeof releases.release> | undefined;
    try {
      ports.release();
      await manager.ensure([ports.ports[0]]);
      const response = await fetch(`http://127.0.0.1:${ports.ports[0]}/_/`);
      assertEquals(response.status, 200);
      client = response.text();
      // Cancellation intentionally interrupts a held client during shutdown.
      void client.catch(() => {});
      if (!held) {
        producer.release();
        assertEquals(await client, 'held response\n');
      }
      closing = releases.release();
      await awaitReleasePhase(laterPhase.promise, events);
      assertEquals((await closing).failed, []);
      if (held) {
        await Promise.allSettled([client]);
        assertEquals(events.includes('response canceled'), true);
        assertEquals(
          events.indexOf('response canceled') < events.indexOf('media entered'),
          true,
        );
      } else assertEquals(await client, 'held response\n');
      assertEquals(events.includes('persistence released'), true);
      assertEquals(manager.list(), []);
    } finally {
      // The watchdog only bounds a failed investigation. Release independently
      // of the release set so the very dependency under investigation cannot
      // hang cleanup, then join both real HTTP tasks.
      producer.release();
      await Promise.allSettled([client, closing]);
      await manager.shutdown();
      console.log('R10 release order:', events);
    }
  });
}

Deno.test('R10 real activation bind failure rolls back its newly opened listener', async () => {
  using ports = reservePorts(1);
  const occupied = Deno.listen({ hostname: '0.0.0.0', port: 0 });
  function response() {
    return new Response('complete');
  }
  const manager = await drainListener(response, ports.ports[0]);
  try {
    ports.release();
    await assertRejects(
      () => manager.ensure([ports.ports[0], occupied.addr.port]),
      Deno.errors.AddrInUse,
    );
    assertEquals(manager.list(), []);
    const rebound = Deno.listen({ hostname: '0.0.0.0', port: ports.ports[0] });
    rebound.close();
  } finally {
    occupied.close();
    await manager.shutdown();
  }
});

Deno.test('R10 listener joins late mutation and producer cleanup before storage close/reopen', async () => {
  using ports = reservePorts(1);
  const dir = await Deno.makeTempDir({ prefix: 'melofon-http-mutation-' });
  const store = await openStore(dir);
  const state = createState(store);
  state.declare('diagnostic.httpMutation', { type: 'string', default: '' });
  const entered = Promise.withResolvers<void>();
  const mutation = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const events: string[] = [];
  const manager = await drainListener(async function mutate() {
    entered.resolve();
    await mutation.promise;
    await state.set('diagnostic.httpMutation', 'committed');
    events.push('mutation committed');
    return new Response(
      new ReadableStream({
        async cancel() {
          canceled.resolve();
          await cleanup.promise;
          events.push('producer cleaned');
        },
      }),
    );
  }, ports.ports[0]);
  const releases = createReleaseSet();
  releases.add('http', () => manager.shutdown(), 0);
  releases.add('store', async () => {
    events.push('store closing');
    await store.close();
  }, 90);
  let client: Promise<unknown> | undefined;
  let closing: ReturnType<typeof releases.release> | undefined;
  try {
    ports.release();
    await manager.ensure([ports.ports[0]]);
    client = fetch(`http://127.0.0.1:${ports.ports[0]}/_/`).then((
      response,
    ) => response.text());
    void client.catch(() => {});
    await entered.promise;
    closing = releases.release();
    await Promise.resolve();
    assertEquals(events, []);
    mutation.resolve();
    await awaitReleasePhase(canceled.promise, events);
    assertEquals(events, ['mutation committed']);
    cleanup.resolve();
    await awaitReleasePhase(closing, events);
    assertEquals((await closing).failed, []);
    assertEquals(events, [
      'mutation committed',
      'producer cleaned',
      'store closing',
    ]);
    const reopened = await openStore(dir);
    try {
      assertEquals(
        await createState(reopened).get('diagnostic.httpMutation'),
        'committed',
      );
    } finally {
      await reopened.close();
    }
  } finally {
    mutation.resolve();
    cleanup.resolve();
    await Promise.allSettled([client, closing]);
    await manager.shutdown();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('R10 listener keeps real WebSocket upgrade association through request views', async () => {
  using ports = reservePorts(1);
  const manager = await drainListener(function upgrade(request) {
    const { response, socket } = Deno.upgradeWebSocket(request);
    socket.onmessage = (message) => socket.send(message.data);
    return response;
  }, ports.ports[0]);
  let socket: WebSocket | undefined;
  try {
    ports.release();
    await manager.ensure([ports.ports[0]]);
    socket = new WebSocket(`ws://127.0.0.1:${ports.ports[0]}/_/`);
    const opened = Promise.withResolvers<void>();
    const message = Promise.withResolvers<unknown>();
    const closed = Promise.withResolvers<void>();
    socket.onopen = () => opened.resolve();
    socket.onerror = () => opened.reject(new Error('WebSocket failed'));
    socket.onmessage = (event) => message.resolve(event.data);
    socket.onclose = () => closed.resolve();
    await awaitReleasePhase(opened.promise, []);
    socket.send('owned upgrade');
    await awaitReleasePhase(message.promise, []);
    assertEquals(await message.promise, 'owned upgrade');
    const closing = manager.shutdown();
    await awaitReleasePhase(Promise.all([closing, closed.promise]), []);
  } finally {
    if (socket?.readyState === WebSocket.OPEN) socket.close();
    await manager.shutdown();
  }
});

Deno.test('R10 HTTP shutdown joins native transcode completion before later cleanup', async () => {
  using ports = reservePorts(1);
  const media = createMedia();
  const nativeDone = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const events: string[] = [];
  // Observe the native completion receipt and hold its final ownership handoff.
  const stream = createStream({
    ...media,
    async transcodeAudio(...args) {
      const audio = await media.transcodeAudio(...args);
      if (!audio) return null;
      return {
        ...audio,
        completion: audio.completion.then(async function nativeCleanup() {
          events.push('native cleaned');
          nativeDone.resolve();
          await cleanup.promise;
        }),
      };
    },
  });
  const manager = await drainListener(async function transcode(request) {
    return (await stream.play(request, {
      path:
        'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3',
      isVideo: false,
    }, 'opus'))!;
  }, ports.ports[0]);
  const releases = createReleaseSet();
  releases.add('http', () => manager.shutdown(), 0);
  releases.add('media', async () => {
    events.push('media closing');
    await media.close();
  }, 40);
  let response: Response | undefined;
  let closing: ReturnType<typeof releases.release> | undefined;
  try {
    ports.release();
    await manager.ensure([ports.ports[0]]);
    response = await fetch(`http://127.0.0.1:${ports.ports[0]}/_/`);
    assertEquals(response.status, 200);
    // Leave the HTTP consumer unread; producer cleanup still belongs to HTTP.
    closing = releases.release();
    await awaitReleasePhase(nativeDone.promise, events);
    assertEquals(events, ['native cleaned']);
    cleanup.resolve();
    await awaitReleasePhase(closing, events);
    assertEquals((await closing).failed, []);
    assertEquals(events, ['native cleaned', 'media closing']);
  } finally {
    cleanup.resolve();
    await response?.body?.cancel().catch(() => {});
    await closing;
    await manager.shutdown();
    await media.close();
  }
});
