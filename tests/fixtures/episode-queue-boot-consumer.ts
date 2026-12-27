import { assert, assertEquals, assertRejects } from '@std/assert';
import dgram from 'node:dgram';
import { startServer } from '../../src/server.ts';
import { openStore, type Store } from '../../src/store/index.ts';
import { dnsQuestions } from '../../src/mdns.ts';
import { reservePorts } from '../helpers/ports.ts';
import { until, wave } from '../helpers/concurrent-playback.ts';
import { startFakeRaop } from '../helpers/fake-raop.ts';
import { airplayAnswer } from '../mdns-builder.ts';

/** Production boot, held before catalog publication, with real native HTTP. */
async function boot(root: string, holdScan = false) {
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  const scanning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let opened!: Store;
  ports.release();
  const server = await startServer({
    exit: (code) => assertEquals(code, 0),
    env: {
      MELOFON_DATA: `${root}/data`,
      MELOFON_SECRET: 'episode-boot-disposable-secret',
      MELOFON_USER: 'admin',
      MELOFON_PASSWORD: 'episode-boot-password',
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_LISTEN_owntone: `${own},${ws}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    async openStore(...args) {
      const store = opened = await openStore(...args);
      const publish = store.catalog.replaceCatalog;
      store.catalog.replaceCatalog = async (...args) => {
        if (holdScan) {
          scanning.resolve();
          await release.promise;
        }
        return await publish(...args);
      };
      return store;
    },
  });
  const origin = `http://melofon.home:${port}`;
  const session = await fetch(`${origin}/api/v1/session`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'episode-boot-password',
      deviceName: 'Episode boot proof',
      use: 'bearer',
    }),
  });
  assertEquals(session.status, 201);
  const { key } = await session.json();
  return {
    server,
    store: opened,
    scanning: scanning.promise,
    release: release.resolve,
    async call(path: string, method = 'GET', body?: unknown) {
      const response = await fetch(`${origin}/api/v1${path}`, {
        method,
        headers: {
          Origin: origin,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert(response.ok, `${path}: ${response.status} ${text}`);
      return text ? JSON.parse(text) : null;
    },
    async close() {
      release.resolve();
      await server.shutdown();
    },
  };
}

Deno.test('a missing download stays at its saved place through early boot and two restarts', async () => {
  const root = await Deno.makeTempDir({ prefix: 'episode-boot-' });
  const audio = wave(44100 * 3, 700);
  const feed = Deno.serve(
    { hostname: '0.0.0.0', port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      return url.pathname === '/episode.wav'
        ? new Response(audio, { headers: { 'Content-Type': 'audio/wav' } })
        : new Response(
          `<rss version="2.0"><channel><title>Boot Show</title>
          <item><guid>one</guid><title>Saved episode</title>
          <enclosure url="${url.origin}/episode.wav" type="audio/wav"/>
          </item></channel></rss>`,
        );
    },
  );
  let running: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    let current = running = await boot(root);
    await current.call('/admin/settings', 'PATCH', {
      changes: [
        { key: 'podcasts.autoDownloadNewest', value: 0 },
        { key: 'podcasts.requestsPerMinute', value: 600000 },
      ],
    });
    const { podcast } = await current.call('/podcasts', 'POST', {
      feedUrl: `http://melofon.home:${feed.addr.port}/feed`,
    });
    const { episodes: [episode] } = await current.call(
      `/podcasts/${podcast.id}/episodes`,
    );
    const path = `/podcast-episodes/${episode.id}`;
    await current.call(`${path}/download`, 'POST', {});
    await until(async () =>
      (await current.call(path)).episode.status === 'completed'
    );
    const { items } = await current.call('/players/1/queue/items', 'POST', {
      references: [{ kind: 'episode', id: episode.id }],
    });
    // Preserve a bookmark without requiring a live household output.
    await current.server.players.get(1).restore({
      queue: current.server.players.get(1).queueView().items,
      nextId: Number(items[0].entryId) + 1,
      version: 2,
      state: 'pause',
      currentIndex: 0,
      positionMs: 1234,
      repeat: 'off',
      shuffle: false,
      consume: false,
    });
    current.server.players.get(1).checkpoint();
    await current.call(`${path}/download`, 'DELETE');
    await current.close();
    running = undefined;

    for (let restart = 0; restart < 2; restart++) {
      current = running = await boot(root, true);
      await current.scanning;
      const { items: queued } = await current.call('/players/1/queue');
      const { player } = await current.call('/players/1');
      assertEquals(queued.map((entry: { entryId: string }) => entry.entryId), [
        items[0].entryId,
      ]);
      assertEquals([
        player.state,
        player.positionMs,
        player.current.kind,
        player.current.episode.id,
      ], ['paused', 1234, 'episode', episode.id]);
      // Close while the first scan is still held. Its cancellation must not
      // discard an episode because it is not in the song catalog.
      await current.close();
      running = undefined;
    }
    const store = await openStore(`${root}/data`);
    try {
      assertEquals((await store.playback.loadQueue(1)).items, [{
        id: Number(items[0].entryId),
        reference: { kind: 'episode', id: episode.id },
      }]);
      assertEquals((await store.playback.loadPlayerState(1))?.positionMs, 1234);
    } finally {
      await store.close();
    }
  } finally {
    await running?.close();
    await feed.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});

/** A real receiver advertised to production's target-only DNS-SD resolver. */
async function speaker() {
  const receiver = await startFakeRaop({ captureAudio: true });
  const dns = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  try {
    await new Promise<void>((resolve, reject) => {
      dns.once('error', reject);
      dns.bind(5353, '127.0.0.1', resolve);
    });
    dns.on('message', (message, peer) => {
      const questions = dnsQuestions(message);
      if (!questions || (message[2] & 0x80) !== 0) return;
      dns.send(
        airplayAnswer({
          instance: '001122334455@Episode Room._raop._tcp.local',
          host: 'episode-room.local',
          address: [127, 0, 0, 1],
          port: receiver.port,
          txt: ['tp=UDP', 'am=AppleTV3,1', 'sr=44100', 'ss=16', 'ch=2'],
          id: message.readUInt16BE(0),
          questions,
        }),
        peer.port,
        peer.address,
      );
    });
    return {
      port: receiver.port,
      close() {
        dns.close();
        receiver.close();
      },
    };
  } catch (error) {
    dns.close();
    receiver.close();
    throw error;
  }
}

Deno.test('production shutdown releases a deleted episode after cancelling every owner', async () => {
  const root = await Deno.makeTempDir({ prefix: 'episode-stop-' });
  const audio = wave(44100 * 12, 900);
  const receiver = await speaker();
  const feed = Deno.serve(
    { hostname: '0.0.0.0', port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      return url.pathname === '/episode.wav'
        ? new Response(audio, { headers: { 'Content-Type': 'audio/wav' } })
        : new Response(
          `<rss version="2.0"><channel><title>Stop Show</title>
          <item><guid>one</guid><title>Playing episode</title>
          <enclosure url="${url.origin}/episode.wav" type="audio/wav"/>
          </item></channel></rss>`,
        );
    },
  );
  let running: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    const current = running = await boot(root);
    await current.call('/admin/settings', 'PATCH', {
      changes: [
        { key: 'podcasts.autoDownloadNewest', value: 0 },
        { key: 'podcasts.requestsPerMinute', value: 600000 },
      ],
    });
    const { podcast } = await current.call('/podcasts', 'POST', {
      feedUrl: `http://melofon.home:${feed.addr.port}/feed`,
    });
    const { episodes: [episode] } = await current.call(
      `/podcasts/${podcast.id}/episodes`,
    );
    const path = `/podcast-episodes/${episode.id}/download`;
    await current.call(path, 'POST', {});
    await until(async () =>
      (await current.store.podcasts.episode(episode.id))?.status === 'completed'
    );
    const file = (await current.store.podcasts.episode(episode.id))!.filePath!;
    const { speaker: output } = await current.call('/speakers', 'POST', {
      protocol: 'airplay',
      address: '127.0.0.1',
      port: receiver.port,
      name: 'Episode Room',
    });
    await current.call(`/players/1/speakers/${output.id}`, 'PUT', {});
    const { items } = await current.call('/players/1/queue/items', 'POST', {
      references: [{ kind: 'episode', id: episode.id }],
      startPlaying: true,
    });
    await until(() =>
      current.server.players.get(1).playerView().itemProgressMs > 0
    );
    await current.call(path, 'DELETE');
    assert((await Deno.stat(file)).isFile, 'the active decoder holds the file');
    await current.close();
    running = undefined;
    await assertRejects(() => Deno.stat(file), Deno.errors.NotFound);
    const store = await openStore(`${root}/data`);
    try {
      assertEquals(
        (await store.playback.loadQueue(1)).items.map(({ id }) => String(id)),
        [items[0].entryId],
      );
    } finally {
      await store.close();
    }
  } finally {
    await running?.close();
    receiver.close();
    await feed.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});
