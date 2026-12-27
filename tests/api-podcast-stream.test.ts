import { assert, assertEquals, assertRejects } from '@std/assert';
import { apiFixture, error } from './helpers/api.ts';
import { restored } from './helpers/prepared.ts';
import { decoded, landmark, RATE } from './h5-helpers.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createNetwork } from '../src/lookups/net.ts';
import { createMedia } from '../src/media.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createPlayback } from '../src/playback.ts';
import { createPlayer } from '../src/player.ts';
import { createPodcasts, type Podcasts } from '../src/podcasts.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { createStream } from '../src/stream.ts';

const songs = 'tests/fixtures/library/Fixture Artist/Fixture Album';
const capabilities = {
  name: 'Native player',
  platform: 'HTTP',
  transcodingProfiles: [{
    container: 'mp3',
    audioCodec: 'mp3',
    protocol: 'http',
  }],
};
const direct = {
  ...capabilities,
  directPlayProfiles: [{
    containers: [],
    audioCodecs: [],
    protocols: ['http'],
  }],
};
const feed = `<rss version="2.0"><channel><title>Signal Path</title>
  <item><guid isPermaLink="false">one</guid><title>First episode</title>
  <enclosure url="https://podcast.test/episode" type="audio/mpeg"/>
  </item></channel></rss>`;

function wav(seconds: number, sample: (index: number) => number) {
  const bytes = RATE * seconds * 4;
  const file = new Uint8Array(44 + bytes);
  const view = new DataView(file.buffer);
  const text = (at: number, value: string) =>
    file.set(new TextEncoder().encode(value), at);
  text(0, 'RIFF');
  view.setUint32(4, file.length - 8, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, bytes, true);
  for (let i = 0; i < RATE * seconds; i++) {
    const value = sample(i);
    view.setInt16(44 + i * 4, value, true);
    view.setInt16(46 + i * 4, value, true);
  }
  return file;
}

async function digest(bytes: BufferSource) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    .toHex();
}

async function waitFor(condition: () => boolean, description: string) {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    assert(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function catalog(dir: string) {
  const store = await openStore(dir);
  try {
    await createLibraries(store).add(
      'Music',
      await Deno.realPath('tests/fixtures/library'),
    );
    await scanLibrary(store);
  } finally {
    await store.close();
  }
}

/** The real podcast, stream and HTTP services over one local feed. */
async function setup() {
  const dir = await restored(
    'api-podcast-stream',
    catalog,
    'melofon-api-podcast-stream-',
  );
  const enclosure = {
    bytes: await Deno.readFile(`${songs}/01 - First Song.mp3`),
    type: 'audio/mpeg',
    status: 200,
  };
  let gate = Promise.resolve();
  let requested = Promise.withResolvers<void>();
  let release = () => {};
  const source = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    async (request) => {
      if (new URL(request.url).pathname === '/feed') return new Response(feed);
      requested.resolve();
      await gate;
      return new Response(enclosure.bytes, {
        status: enclosure.status,
        headers: { 'content-type': enclosure.type },
      });
    },
  );
  const media = createMedia();
  let podcasts!: Podcasts;
  let leases = 0, acquired = 0;
  const f = await apiFixture({
    storeDir: dir,
    services: async (f) => {
      podcasts = await createPodcasts({
        store: f.store,
        state: f.state,
        dataDir: f.dir,
        notify: f.notify,
        media,
        network: createNetwork({
          state: f.state,
          fixtures: { 'podcast.test': `http://127.0.0.1:${source.addr.port}` },
        }),
      });
      await f.state.set('podcasts.autoDownloadNewest', '0');
      await f.state.set('podcasts.requestsPerMinute', '600000');
      const fileSource = podcasts.fileSource;
      podcasts.fileSource = async function countedFileSource(id) {
        const file = await fileSource(id);
        if (!file) return null;
        leases++;
        acquired++;
        let held = true;
        return {
          ...file,
          async release() {
            await file.release();
            if (held) leases--;
            held = false;
          },
        };
      };
      const library = createLibrary(f.store);
      return {
        podcasts,
        library,
        playback: createPlayback({
          library,
          player: createPlayer(),
          cfg: f.cfg,
          notify: f.notify,
          nowPlaying: createNowPlaying(f.store, { state: f.state }),
          sessions: f.auth.sessions,
        }),
        stream: createStream(
          media,
          f.cfg,
          undefined,
          undefined,
          f.auth.sessions,
        ),
      };
    },
  });
  const { credential } = await f.login('bearer');
  const channel = await podcasts.addChannel('https://podcast.test/feed');
  const [{ id }] = await podcasts.episodes(channel.id);
  const path = `/api/v1/podcast-episodes/${id}`;
  const headers = { Authorization: `Bearer ${credential}` };
  return {
    f,
    dir,
    media,
    podcasts,
    enclosure,
    credential,
    channelId: channel.id,
    id,
    path,
    counts: () => ({ leases, acquired }),
    idle: () => waitFor(() => leases === 0, 'every episode lease'),
    get: (url: string, extra?: Record<string, string>) =>
      f.get(url, credential, extra),
    head: (url: string) => f.request(url, { method: 'HEAD', headers }),
    remove: (url: string) => f.request(url, { method: 'DELETE', headers }),
    async episode(prefix = '') {
      const response = await f.get(prefix + path, credential);
      assertEquals(response.status, 200);
      return (await response.json()).episode;
    },
    async register(body: unknown) {
      const response = await f.json(
        '/api/v1/me/playback-capabilities',
        'PUT',
        body,
        credential,
      );
      assertEquals(response.status, 200, await response.text());
    },
    async download() {
      const response = await f.json(`${path}/download`, 'POST', {}, credential);
      assertEquals(response.status, 202);
      return (await response.json()).episode;
    },
    async downloaded() {
      await podcasts.download(id);
      await podcasts.idle();
      const row = (await podcasts.episode(id))!;
      assertEquals(row.status, 'completed');
      return row.filePath!;
    },
    hold() {
      const held = Promise.withResolvers<void>();
      gate = held.promise;
      release = held.resolve;
      requested = Promise.withResolvers<void>();
      return { requested: requested.promise, release: held.resolve };
    },
    async close() {
      release();
      await podcasts.close();
      await f.close();
      await media.close();
      await source.shutdown();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('API episode stream: originals, middle ranges and HEAD', async () => {
  const t = await setup();
  try {
    await t.register(direct);
    await t.downloaded();
    const { streamUrl } = await t.episode();
    assertEquals(streamUrl, `${t.path}/stream`);
    const original = t.enclosure.bytes;

    const whole = await t.get(streamUrl);
    assertEquals(whole.status, 200);
    assertEquals(new Uint8Array(await whole.arrayBuffer()), original);
    assertEquals(whole.headers.get('content-type'), 'audio/mpeg');

    const middle = Math.floor(original.length / 2);
    const range = await t.get(streamUrl, {
      Range: `bytes=${middle}-${middle + 99}`,
    });
    assertEquals(range.status, 206);
    assertEquals(
      range.headers.get('content-range'),
      `bytes ${middle}-${middle + 99}/${original.length}`,
    );
    assertEquals(
      new Uint8Array(await range.arrayBuffer()),
      original.slice(middle, middle + 100),
    );

    const head = await t.head(streamUrl);
    assertEquals(head.status, 200);
    assertEquals((await head.arrayBuffer()).byteLength, 0);
    for (
      const name of [
        'accept-ranges',
        'content-length',
        'content-type',
        'etag',
        'last-modified',
        'x-content-duration',
      ]
    ) {
      assert(head.headers.get(name), name);
      assertEquals(head.headers.get(name), whole.headers.get(name), name);
    }
    const cached = await t.get(streamUrl, {
      'If-None-Match': whole.headers.get('etag')!,
    });
    assertEquals(cached.status, 304);
    await cached.body?.cancel();
    await t.idle();
    assertEquals(t.counts().acquired, 4);
  } finally {
    await t.close();
  }
});

Deno.test('API episode stream: a transcode starts at startMs', async () => {
  const t = await setup();
  try {
    await t.register(capabilities);
    t.enclosure.bytes = wav(6, (i) => Math.round(12000 * landmark(i / RATE)));
    t.enclosure.type = 'audio/wav';
    await t.downloaded();
    const { streamUrl } = await t.episode();
    const response = await t.get(`${streamUrl}?startMs=2417`);
    assertEquals(response.headers.get('accept-ranges'), 'none');
    assertEquals(response.headers.get('x-content-duration'), '6');
    await decoded(t, response, 'mp3', 2);
    await t.idle();
  } finally {
    await t.close();
  }
});

Deno.test('API episode stream: refusals name the reason and hold no file', async () => {
  const t = await setup();
  try {
    const stream = `${t.path}/stream`;
    assertEquals((await t.episode()).streamUrl, null);
    await error(await t.get(stream), 409, 'episode_not_downloaded');
    assertEquals((await t.head(stream)).status, 409);

    const [song] = await createLibrary(t.f.store).listSongs({
      size: 1,
      offset: 0,
    });
    await t.downloaded();
    for (const id of ['missing', song.id, `stream-${t.id}`, t.channelId]) {
      await error(
        await t.get(`/api/v1/podcast-episodes/${id}/stream`),
        404,
        'not_found',
      );
    }
    for (const id of [t.id, `stream-${t.id}`]) {
      await error(
        await t.get(`/api/v1/songs/${id}/stream`),
        404,
        'not_found',
      );
    }
    await error(
      await t.get(`${stream}?startMs=-1`),
      400,
      'invalid_field',
      'startMs',
    );
    await error(await t.get(`${stream}?path=x`), 400, 'unknown_field', 'path');
    for (const url of [t.path, stream]) {
      await error(await t.f.get(url), 401, 'unauthenticated');
      await error(await t.f.get(url, 'invalid'), 401, 'unauthenticated');
    }
    assertEquals(t.counts().acquired, 0);

    await t.register({
      ...capabilities,
      transcodingProfiles: [{
        container: 'unknown',
        audioCodec: 'unknown',
        protocol: 'http',
      }],
    });
    await error(await t.get(stream), 422, 'incompatible_media');
    assertEquals(t.counts(), { leases: 0, acquired: 1 });
  } finally {
    await t.close();
  }
});

Deno.test('API episode stream: an older copy plays while its replacement downloads or fails', async () => {
  const t = await setup();
  try {
    await t.register(direct);
    const streamUrl = `${t.path}/stream`;
    const plays = async function plays(bytes: Uint8Array) {
      const response = await t.get(streamUrl);
      assertEquals(response.status, 200);
      assertEquals(new Uint8Array(await response.arrayBuffer()), bytes);
    };
    const first = t.enclosure.bytes;
    await t.downloaded();
    const second = await Deno.readFile(`${songs}/02 - Second Song.mp3`);
    for (const fails of [true, false]) {
      Object.assign(t.enclosure, { bytes: second, status: fails ? 503 : 200 });
      const held = t.hold();
      const queued = await t.download();
      await held.requested;
      assertEquals([queued.status, queued.streamUrl], [
        'downloading',
        streamUrl,
      ]);
      assertEquals((await t.episode()).streamUrl, streamUrl);
      await plays(first);
      held.release();
      await t.podcasts.idle();
      const settled = await t.episode();
      assertEquals([settled.status, settled.streamUrl], [
        fails ? 'error' : 'completed',
        streamUrl,
      ]);
      await plays(fails ? first : second);
    }
  } finally {
    await t.close();
  }
});

for (const ending of ['finishes', 'disconnects'] as const) {
  Deno.test(`API episode stream: a deleted download stays until its client ${ending}`, async () => {
    const t = await setup();
    const controller = new AbortController();
    try {
      await t.register(direct);
      // Far more than the sockets can buffer, so the server is still reading.
      t.enclosure.bytes = wav(240, (i) => i % 32768);
      t.enclosure.type = 'audio/wav';
      const file = await t.downloaded();
      const response = await fetch(`${t.f.origin}${t.path}/stream`, {
        headers: { Authorization: `Bearer ${t.credential}` },
        signal: controller.signal,
      });
      assertEquals(response.status, 200);
      const reader = response.body!.getReader();
      const chunks = [(await reader.read()).value!];

      assertEquals((await t.remove(`${t.path}/download`)).status, 204);
      const episode = await t.episode();
      assertEquals([episode.status, episode.streamUrl], ['deleted', null]);
      await error(
        await t.get(`${t.path}/stream`),
        409,
        'episode_not_downloaded',
      );
      assertEquals(t.counts().leases, 1);
      assert((await Deno.stat(file)).isFile);

      if (ending === 'finishes') {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        assertEquals(
          await digest(await new Blob(chunks).arrayBuffer()),
          await digest(t.enclosure.bytes),
        );
      } else {
        controller.abort();
        await reader.cancel().catch(() => {});
      }
      await t.idle();
      await assertRejects(() => Deno.stat(file), Deno.errors.NotFound);
    } finally {
      controller.abort();
      await t.close();
    }
  });
}

Deno.test('API episode stream: streamUrl works as returned at / and /music/', async () => {
  const t = await setup();
  try {
    await t.register(direct);
    await t.downloaded();
    for (const prefix of ['', '/music']) {
      await t.f.state.set(
        'server.baseUrl',
        prefix ? `${t.f.origin}${prefix}` : '',
      );
      const listed = await t.get(
        `${prefix}/api/v1/podcasts/${t.channelId}/episodes`,
      );
      const { episodes: [episode] } = await listed.json();
      assertEquals(episode, await t.episode(prefix));
      assertEquals(episode.streamUrl, `${prefix}${t.path}/stream`);
      const text = JSON.stringify(episode);
      assert(!text.includes('podcast.test') && !text.includes(t.dir));
      const response = await t.get(episode.streamUrl);
      assertEquals(response.status, 200);
      assertEquals(
        new Uint8Array(await response.arrayBuffer()),
        t.enclosure.bytes,
      );
    }
  } finally {
    await t.close();
  }
});

Deno.test('API episode stream: streaming reports no playback', async () => {
  const t = await setup();
  try {
    await t.downloaded();
    t.f.notifications.length = 0;
    const { streamUrl } = await t.episode();
    for (const query of ['', '?format=opus', '?startMs=100']) {
      const response = await t.get(streamUrl + query);
      assertEquals(response.status, 200);
      assert((await response.arrayBuffer()).byteLength > 0);
    }
    assertEquals((await t.head(streamUrl)).status, 200);
    await t.idle();
    const sql = rawSql(t.f.store);
    for (const table of ['listens', 'now_playing', 'client_players']) {
      assertEquals(await sql.all(`SELECT * FROM ${table}`), [], table);
    }
    const { nowPlaying } = await (await t.get('/api/v1/now-playing')).json();
    assertEquals(nowPlaying, []);
    assertEquals(t.f.notifications, []);
  } finally {
    await t.close();
  }
});
