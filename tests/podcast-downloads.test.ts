import { assert, assertEquals, assertRejects } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { createState } from '../src/state.ts';
import { createPodcasts } from '../src/podcasts.ts';
import { createPodcastProgress } from '../src/podcast-progress.ts';
import { createNetwork } from '../src/lookups/net.ts';
import { createMedia } from '../src/media.ts';
import { createLibrary } from '../src/library.ts';
import { createArtwork } from '../src/artwork.ts';
import { imageHeader } from '../src/image-header.ts';
import { createStream } from '../src/stream.ts';
import { createFileSource } from '../src/file-source.ts';
import { createPlayback } from '../src/playback.ts';
import { createOutputs, createPlayer } from '../src/player.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { seedFirstUser } from '../src/users.ts';
import { createUserService } from '../src/user.ts';
import { createBinds } from '../src/binds.ts';
import { loadLayers } from '../src/layers.ts';
import { facade } from '../src/facade.ts';
import { createNotify, type NotifyFn } from '../src/notify.ts';

const AUTH = 'u=admin&p=test&v=1.16.1&c=p2&f=json';
const fixture = 'tests/fixtures/library/Fixture Artist/Fixture Album';
const item = (n: number, url = `https://files.test/${n}.mp3`) =>
  `<item><guid>${n}</guid><title>Episode ${n}</title><pubDate>${
    new Date(Date.UTC(2026, 9, n)).toUTCString()
  }</pubDate><enclosure url="${url}" type="audio/mpeg"/><itunes:duration>9999</itunes:duration></item>`;
const feed = (items: string, image = true) =>
  `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>P2 Show</title>${
    image ? '<itunes:image href="https://images.test/cover.jpg"/>' : ''
  }${items}</channel></rss>`;

async function setup(auto: number | null = 0) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-p2-' });
  const dataDir = `${dir}/data`;
  let store = await openStore(dataDir);
  let state = createState(store);
  const notify = createNotify();
  let podcastProgress = createPodcastProgress(store, notify);
  const events: Parameters<NotifyFn>[] = [];
  notify.subscribe((...event) => events.push(event));
  const media = createMedia();
  const audio = await Deno.readFile(`${fixture}/01 - First Song.mp3`);
  const picture = await Deno.readFile(`${fixture}/cover.jpg`);
  let xml = feed(item(1));
  let imageType = 'image/jpeg';
  let imageBytes = picture;
  let audioBytes = audio;
  let audioStatus = 200;
  let audioType = 'audio/mpeg';
  let audioBody: (() => ReadableStream<Uint8Array>) | undefined;
  let release: Promise<void> = Promise.resolve();
  let started = Promise.withResolvers<void>();
  const hits: string[] = [];
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    async (request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      hits.push(path);
      if (path === '/show') {
        return new Response(null, {
          status: 301,
          headers: { location: '/feeds/current?edition=2' },
        });
      }
      if (path === '/feeds/current') {
        return new Response(null, {
          status: 302,
          headers: { location: '../shows/news/feed.xml?edition=2' },
        });
      }
      if (path === '/shows/news/feed.xml') return new Response(xml);
      if (path === '/artwork.jpg' || path === '/episode.mp3') {
        return new Response('wrong directory', { status: 404 });
      }
      if (path === '/shows/news/artwork.jpg') {
        return new Response(imageBytes, {
          headers: { 'content-type': imageType },
        });
      }
      if (path === '/feed') return new Response(xml);
      if (path === '/cover.jpg') {
        return new Response(imageBytes, {
          headers: { 'content-type': imageType },
        });
      }
      if (path === '/redirect.mp3') {
        return new Response(null, {
          status: 302,
          headers: {
            location: `http://127.0.0.1:${server.addr.port}/private.mp3`,
          },
        });
      }
      started.resolve();
      await release;
      return new Response(audioBody?.() ?? audioBytes, {
        status: audioStatus,
        headers: { 'content-type': audioType },
      });
    },
  );
  const network = () =>
    createNetwork({
      state,
      fixtures: Object.fromEntries(
        ['feed.test', 'files.test', 'images.test'].map((
          host,
        ) => [host, `http://127.0.0.1:${server.addr.port}`]),
      ),
    });
  state.declare('podcasts.autoDownloadNewest', {
    type: 'integer',
    default: 1,
    minimum: 0,
  });
  if (auto !== null) {
    await state.set('podcasts.autoDownloadNewest', String(auto));
  }
  let podcasts = await createPodcasts({
    store,
    state,
    notify,
    media,
    network: network(),
    dataDir,
  });
  await state.set('podcasts.requestsPerMinute', '600000');
  const cfg = {
    listen: undefined,
    dataDir,
    user: 'admin',
    password: 'test',
    secret: 'p2',
    version: 'test',
  };
  await seedFirstUser(store, cfg);
  const library = createLibrary(store);
  const player = createPlayer();
  const nowPlaying = createNowPlaying(store);
  const playback = createPlayback({ player, nowPlaying, library, cfg });
  const stream = createStream(
    media,
    cfg,
    undefined,
    createFileSource(library, { fileSource: (id) => podcasts.fileSource(id) }),
  );
  const artwork = createArtwork(library, {
    state,
    dataDir,
    podcasts: {
      cover: (id, max, read) => podcasts.cover(id, max, read),
      coverPaths: (...args) => podcasts.coverPaths(...args),
    },
  });
  const bag = {
    cfg,
    state,
    library,
    podcasts,
    stream,
    podcastProgress,
    artwork,
    playback,
    player,
    nowPlaying,
    outputs: createOutputs(),
    user: createUserService(store, cfg),
    binds: createBinds(() => layers, {}),
  };
  const core = await pathfinder({ roots: ['core/'], app: { store, cfg } });
  const layers = await loadLayers({ app: bag });
  let app = facade(core, layers);
  const owntone = facade(core, layers, {
    listenPort: 3689,
    defaultPort: 4534,
    env: {},
  });
  return {
    dir,
    dataDir,
    media,
    audio,
    stream,
    picture,
    hits,
    events,
    notify,
    app,
    library,
    playback,
    nowPlaying,
    get state() {
      return state;
    },
    ownPlayer: () => owntone(new Request('http://x/api/player')),
    get store() {
      return store;
    },
    get podcasts() {
      return podcasts;
    },
    feed(body: string) {
      xml = body;
    },
    image(type: string, bytes = picture) {
      imageType = type;
      imageBytes = bytes;
    },
    audioResponse(bytes: Uint8Array, status = 200, type = 'audio/mpeg') {
      audioBytes = new Uint8Array(bytes);
      audioStatus = status;
      audioType = type;
    },
    audioStream(body: () => ReadableStream<Uint8Array>) {
      audioBody = body;
    },
    hold() {
      const barrier = Promise.withResolvers<void>();
      release = barrier.promise;
      started = Promise.withResolvers<void>();
      return {
        started: started.promise,
        release: () => {
          barrier.resolve();
          release = Promise.resolve();
        },
      };
    },
    async add() {
      return await podcasts.addChannel('https://feed.test/feed');
    },
    call(op: string, extra = '', init?: RequestInit) {
      return app(new Request(`http://x/rest/${op}?${AUTH}${extra}`, init));
    },
    async restart(reopen = false) {
      await podcasts.close();
      await podcastProgress.close();
      if (reopen) {
        await store.close();
        store = await openStore(dataDir);
        state = createState(store);
      }
      podcastProgress = createPodcastProgress(store, notify);
      podcasts = await createPodcasts({
        store,
        state,
        notify,
        media,
        network: network(),
        dataDir,
      });
      const nextLibrary = createLibrary(store);
      const nextBag = {
        ...bag,
        state,
        podcasts,
        podcastProgress,
        library: nextLibrary,
        stream: createStream(
          media,
          cfg,
          undefined,
          createFileSource(nextLibrary, podcasts),
        ),
        artwork: createArtwork(nextLibrary, { state, dataDir, podcasts }),
        user: createUserService(store, cfg),
      };
      const nextLayers = await loadLayers({ app: nextBag });
      app = facade(core, nextLayers);
    },
    async close() {
      await podcasts.close();
      await podcastProgress.close();
      playback.close();
      await server.shutdown();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

async function decoded(media: ReturnType<typeof createMedia>, path: string) {
  const pcm = await media.decodePcm(path);
  assert(pcm);
  let count = 0;
  for await (const bytes of pcm) count += bytes.length;
  assert(count > 0);
  return count;
}

for (const mode of ['get', 'raw', 'download', 'transcode'] as const) {
  Deno.test(`podcast ${mode} owns resolved generation across completed replacement`, async () => {
    const s = await setup();
    const acquired = Promise.withResolvers<string>();
    const proceed = Promise.withResolvers<void>();
    const source = s.stream.source;
    let pending: Promise<Response> | undefined;
    let response: Response | undefined;
    try {
      const channel = await s.add();
      const [episode] = await s.podcasts.episodes(channel.id);
      await s.podcasts.download(episode.id);
      await s.podcasts.idle();
      const streamId = (await s.podcasts.episode(episode.id))!.streamId!;
      const firstDuration = mode === 'transcode'
        ? await podcastOpusPcmSize(s, streamId, 'first')
        : undefined;
      s.stream.source = async function heldSource(id) {
        const lease = await source(id);
        assert(lease);
        acquired.resolve(lease.path);
        await proceed.promise;
        return lease;
      };
      pending = s.call(
        mode === 'download' ? 'download' : 'stream',
        `&id=${streamId}${
          mode === 'raw'
            ? '&format=raw'
            : mode === 'transcode'
            ? '&format=opus'
            : ''
        }`,
      );
      const oldPath = await acquired.promise;
      const replacement = mode === 'transcode'
        ? { path: 'tests/fixtures/media/clip.flac', type: 'audio/flac' }
        : { path: `${fixture}/02 - Second Song.mp3`, type: 'audio/mpeg' };
      const next = await Deno.readFile(replacement.path);
      s.audioResponse(next, 200, replacement.type);
      await s.podcasts.download(episode.id);
      await s.podcasts.idle();
      const current = await source(streamId);
      assert(current);
      assert(current.path !== oldPath);
      await current.release?.();
      assertEquals(await Deno.readFile(oldPath), s.audio);
      proceed.resolve();
      response = await pending;
      assertEquals(response.status, 200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (mode === 'transcode') {
        const output = `${s.dir}/old-generation.opus`;
        await Deno.writeFile(output, bytes);
        assertEquals(await decoded(s.media, output), firstDuration);
        s.stream.source = source;
        assert(
          await podcastOpusPcmSize(s, streamId, 'second') !== firstDuration,
          'replacement must decode to a distinct duration',
        );
      } else assertEquals(bytes, s.audio);
      await assertRejects(() => Deno.stat(oldPath), Deno.errors.NotFound);
      assertEquals(await Deno.readFile(current.path), next);
    } finally {
      proceed.resolve();
      if (!response && pending) response = await pending.catch(() => undefined);
      if (response?.body && !response.bodyUsed) await response.body.cancel();
      s.stream.source = source;
      await s.close();
    }
  });
}

async function podcastOpusPcmSize(
  s: Awaited<ReturnType<typeof setup>>,
  streamId: string,
  name: string,
) {
  const response = await s.call('stream', `&id=${streamId}&format=opus`);
  assertEquals(response.status, 200);
  const path = `${s.dir}/${name}.opus`;
  await Deno.writeFile(path, new Uint8Array(await response.arrayBuffer()));
  return await decoded(s.media, path);
}

function expectPodcastPublication(
  s: Awaited<ReturnType<typeof setup>>,
  channelId: string,
  episodes: string[][],
) {
  assertEquals(
    s.events.splice(0),
    episodes.map((ids) => [
      ['library'],
      { podcasts: [channelId], ...(ids.length ? { episodes: ids } : {}) },
      'all',
    ]),
  );
}

Deno.test('podcast publication covers image-free feeds, queue, replacements, deletion and failed refresh', async () => {
  const s = await setup();
  let barrier: ReturnType<typeof s.hold> | undefined;
  try {
    s.feed(feed(item(1), false));
    const channel = await s.add();
    const [episode] = await s.podcasts.episodes(channel.id);
    expectPodcastPublication(s, channel.id, [[], []]); // Add and saveFeed.
    for (const fail of [false, true]) {
      s.audioResponse(s.audio, fail ? 404 : 200);
      barrier = s.hold();
      await s.podcasts.download(episode.id);
      await barrier.started;
      expectPodcastPublication(s, channel.id, [[episode.id]]);
      assertEquals(
        (await s.podcasts.episode(episode.id))?.status,
        'downloading',
      );
      await s.podcasts.download(episode.id); // Already queued, no write.
      assertEquals(s.events, []);
      barrier.release();
      await s.podcasts.idle();
      expectPodcastPublication(s, channel.id, [[episode.id]]);
      assertEquals(
        (await s.podcasts.episode(episode.id))?.status,
        fail ? 'error' : 'completed',
      );
      await assertPlayable(s, episode.id, s.audio);
    }
    await s.podcasts.deleteEpisode(episode.id);
    expectPodcastPublication(s, channel.id, [[episode.id]]);
    assertEquals((await s.podcasts.episode(episode.id))?.status, 'deleted');
    await s.podcasts.deleteEpisode(episode.id);
    await s.podcasts.download('missing');
    await s.podcasts.deleteEpisode('missing');
    await s.podcasts.refresh('missing');
    await s.podcasts.channels();
    await s.podcasts.episodes(channel.id);
    assertEquals(s.events, []);
    s.feed('not a feed');
    await s.podcasts.refresh(channel.id);
    expectPodcastPublication(s, channel.id, [[]]);
    assertEquals((await s.store.podcasts.channel(channel.id))?.status, 'error');
    await s.podcasts.deleteChannel(channel.id);
    expectPodcastPublication(s, channel.id, [[episode.id]]);
    assertEquals(await s.podcasts.channels(), []);
    assertEquals(await s.podcasts.deleteChannel(channel.id), false);
    assertEquals(s.events, []);
  } finally {
    barrier?.release();
    await s.close();
  }
});

Deno.test('podcast automatic queue, cover publication and retention each invalidate their durable state', async () => {
  const s = await setup(2);
  try {
    s.feed(feed(item(1) + item(2)));
    const channel = await s.add();
    await s.podcasts.idle();
    const episodes = await s.podcasts.episodes(channel.id);
    assertEquals(episodes.map((row) => row.status), ['completed', 'completed']);
    expectPodcastPublication(s, channel.id, [
      [],
      [],
      [], // Add, feed and cover.
      [episodes[0].id],
      [episodes[1].id], // Automatic queue.
      [episodes[0].id],
      [episodes[1].id], // Downloads.
    ]);
    await s.state.set('podcasts.keepEpisodes', '1');
    await s.podcasts.idle();
    expectPodcastPublication(s, channel.id, [[episodes[1].id]]);
    assertEquals((await s.podcasts.episode(episodes[1].id))?.status, 'deleted');
    await s.podcasts.refresh(channel.id);
    await s.podcasts.idle();
    expectPodcastPublication(s, channel.id, [[]]); // Unchanged cover/queue.
  } finally {
    await s.close();
  }
});

for (const operation of ['episode', 'channel', 'retention'] as const) {
  Deno.test(`podcast ${operation} publishes before failing obsolete-file retirement`, async () => {
    const s = await setup();
    const remove = Deno.remove;
    try {
      s.feed(feed(item(1) + item(2), false));
      const channel = await s.add();
      const episodes = await s.podcasts.episodes(channel.id);
      for (const row of episodes) {
        await s.podcasts.download(row.id);
        await s.podcasts.idle();
      }
      s.events.length = 0;
      const directory = `${s.dataDir}/podcasts/${channel.id}`;
      const target = episodes[1];
      if (operation === 'retention') {
        // Keep the candidates readable through validation, then fail the unlink.
        const path = (await s.podcasts.episode(target.id))!.filePath;
        Deno.remove = function refuseRetirement(file, options) {
          if (file === path) {
            return Promise.reject(
              new Deno.errors.PermissionDenied('test unlink'),
            );
          }
          return remove(file, options);
        };
        await s.state.set('podcasts.keepEpisodes', '1');
        await s.podcasts.idle();
      } else {
        await Deno.rename(directory, `${directory}.saved`);
        await Deno.writeTextFile(directory, 'not a directory');
        await assertRejects(() =>
          operation === 'episode'
            ? s.podcasts.deleteEpisode(target.id)
            : s.podcasts.deleteChannel(channel.id)
        );
      }
      expectPodcastPublication(s, channel.id, [
        operation === 'channel' ? episodes.map((row) => row.id) : [target.id],
      ]);
      assertEquals(
        (await s.podcasts.episode(target.id))?.status ?? null,
        operation === 'channel' ? null : 'deleted',
      );
    } finally {
      Deno.remove = remove;
      await s.close();
    }
  });
}

Deno.test('redirected feed resources resolve from the final document directory and serve those bytes', async () => {
  const s = await setup();
  try {
    s.feed(
      feed(item(1, 'episode.mp3')).replace(
        'https://images.test/cover.jpg',
        'artwork.jpg',
      ),
    );
    const channel = await s.podcasts.addChannel('https://feed.test/show');
    assertEquals(channel.feedUrl, 'https://feed.test/show');
    assertEquals(channel.imageUrl, 'https://feed.test/shows/news/artwork.jpg');
    assert(channel.imagePath);
    assertEquals(await Deno.readFile(channel.imagePath), s.picture);
    const [episode] = await s.podcasts.episodes(channel.id);
    assertEquals(
      episode.enclosureUrl,
      'https://feed.test/shows/news/episode.mp3',
    );
    await s.podcasts.download(episode.id);
    await s.podcasts.idle();
    const downloaded = (await s.podcasts.episode(episode.id))!;
    assertEquals(downloaded.status, 'completed');
    assert(downloaded.streamId);
    const response = await s.call(
      'stream',
      `&id=${downloaded.streamId}&format=raw`,
    );
    assertEquals(response.status, 200);
    assertEquals(new Uint8Array(await response.arrayBuffer()), s.audio);
    const cover = await s.call('getCoverArt', `&id=${channel.id}`);
    assertEquals(cover.status, 200);
    assertEquals(new Uint8Array(await cover.arrayBuffer()), s.picture);
    assertEquals(s.hits, [
      '/show',
      '/feeds/current',
      '/shows/news/feed.xml',
      '/shows/news/artwork.jpg',
      '/shows/news/episode.mp3',
    ]);
  } finally {
    await s.close();
  }
});

async function assertPlayable(
  s: Awaited<ReturnType<typeof setup>>,
  id: string,
  bytes: Uint8Array,
  contentType = 'audio/mpeg',
) {
  const row = (await s.podcasts.episode(id))!;
  assert(row.streamId && row.filePath);
  const response = await s.call('stream', `&id=${row.streamId}&format=raw`);
  assertEquals(response.status, 200);
  assertEquals(new Uint8Array(await response.arrayBuffer()), bytes);
  const payload = await (await s.call('getPodcasts', `&id=${row.channelId}`))
    .json();
  const wire = payload['subsonic-response'].podcasts.channel[0].episode.find(
    (episode: { id: string }) => episode.id === id,
  );
  assertEquals(wire.streamId, row.streamId);
  assertEquals(wire.status, row.status);
  assertEquals(wire.size, bytes.length);
  assertEquals(wire.suffix, row.filePath.split('.').pop());
  assertEquals(wire.contentType, contentType);
  return row;
}

Deno.test('failed podcast replacements retain committed bytes and measured facts across feed refresh and reopen', async () => {
  const s = await setup();
  try {
    const channel = await s.add();
    const [fresh] = await s.podcasts.episodes(channel.id);
    await s.podcasts.download(fresh.id);
    await s.podcasts.idle();
    const committed = await assertPlayable(s, fresh.id, s.audio);
    s.feed(feed(item(1).replace('type="audio/mpeg"', 'type="audio/flac"')));
    await s.podcasts.refresh(channel.id);
    assertEquals(
      (await s.podcasts.episode(fresh.id))?.contentType,
      'audio/flac',
    );
    await assertPlayable(s, fresh.id, s.audio);
    for (const failure of ['http', 'audio', 'size']) {
      s.audioResponse(
        failure === 'audio' ? new TextEncoder().encode('not audio') : s.audio,
        failure === 'http' ? 404 : 200,
      );
      await s.state.set(
        'podcasts.maxEpisodeMegabytes',
        failure === 'size' ? '0.001' : '1024',
      );
      await s.podcasts.download(fresh.id);
      await s.podcasts.idle();
      const failed = await assertPlayable(s, fresh.id, s.audio);
      assertEquals(failed.status, 'error');
      assert(failed.errorMessage);
      assertEquals(failed.filePath, committed.filePath);
      assertEquals(failed.duration, committed.duration);
      await s.podcasts.refresh(channel.id);
      assertEquals(
        (await s.podcasts.episode(fresh.id))?.duration,
        committed.duration,
      );
    }
    await s.restart(true);
    const reopened = await assertPlayable(s, fresh.id, s.audio);
    assertEquals(reopened.status, 'error');
    assertEquals(reopened.filePath, committed.filePath);
    const names = [];
    for await (
      const entry of Deno.readDir(`${s.dataDir}/podcasts/${channel.id}`)
    ) {
      names.push(entry.name);
    }
    assertEquals(
      names.sort(),
      ['cover.jpg', committed.filePath!.split('/').pop()!].sort(),
    );
  } finally {
    await s.close();
  }
});

Deno.test('held podcast replacements keep old streams until unique same and different suffix publication', async () => {
  const s = await setup();
  let barrier: ReturnType<typeof s.hold> | undefined;
  try {
    const channel = await s.add();
    const [fresh] = await s.podcasts.episodes(channel.id);
    await s.podcasts.download(fresh.id);
    await s.podcasts.idle();
    let committed = await assertPlayable(s, fresh.id, s.audio);
    let bytes = s.audio;
    let contentType = 'audio/mpeg';
    for (const type of ['audio/mpeg', 'audio/flac']) {
      const next = await Deno.readFile(
        type === 'audio/mpeg'
          ? `${fixture}/02 - Second Song.mp3`
          : 'tests/fixtures/media/clip.flac',
      );
      s.audioResponse(next, 200, type);
      barrier = s.hold();
      await s.podcasts.download(fresh.id);
      await barrier.started;
      const held = await assertPlayable(s, fresh.id, bytes, contentType);
      assertEquals(held.status, 'downloading');
      assertEquals(held.filePath, committed.filePath);
      await s.podcasts.refresh(channel.id);
      assertEquals(
        (await s.podcasts.episode(fresh.id))?.duration,
        committed.duration,
      );
      barrier.release();
      await s.podcasts.idle();
      const published = await assertPlayable(s, fresh.id, next, type);
      assertEquals(published.status, 'completed');
      assert(published.filePath !== committed.filePath);
      assertEquals(
        published.filePath!.split('.').pop(),
        type === 'audio/mpeg' ? 'mp3' : 'flac',
      );
      await assertRejects(
        () => Deno.stat(committed.filePath!),
        Deno.errors.NotFound,
      );
      committed = published;
      bytes = next;
      contentType = type;
    }
  } finally {
    barrier?.release();
    await s.close();
  }
});

Deno.test('shutdown retains replacement intent and committed bytes through reopen and startup reconciliation', async () => {
  const s = await setup();
  let barrier: ReturnType<typeof s.hold> | undefined;
  try {
    const channel = await s.add();
    const [fresh] = await s.podcasts.episodes(channel.id);
    await s.podcasts.download(fresh.id);
    await s.podcasts.idle();
    const committed = await assertPlayable(s, fresh.id, s.audio);
    barrier = s.hold();
    await s.podcasts.download(fresh.id);
    await barrier.started;
    const closing = s.podcasts.close();
    barrier.release();
    await closing;
    assertEquals((await s.podcasts.episode(fresh.id))?.status, 'downloading');
    const dir = `${s.dataDir}/podcasts/${channel.id}`;
    const orphan = `${dir}/${fresh.id}.${crypto.randomUUID()}.mp3`;
    const staging = `${dir}/${fresh.id}.download.stale.part`;
    const unrelated = `${dir}/unrelated.mp3`;
    await Deno.writeFile(orphan, s.audio);
    await Deno.writeTextFile(staging, 'interrupted');
    await Deno.writeTextFile(unrelated, 'keep');
    barrier = s.hold();
    await s.restart(true);
    await barrier.started;
    const held = await assertPlayable(s, fresh.id, s.audio);
    assertEquals(held.filePath, committed.filePath);
    assertEquals(held.status, 'downloading');
    await assertRejects(() => Deno.stat(orphan), Deno.errors.NotFound);
    await assertRejects(() => Deno.stat(staging), Deno.errors.NotFound);
    assertEquals(await Deno.readTextFile(unrelated), 'keep');
    assertEquals(await Deno.readFile(channel.imagePath!), s.picture);
    barrier.release();
    await s.podcasts.idle();
    const published = await assertPlayable(s, fresh.id, s.audio);
    assert(published.filePath !== committed.filePath);
    await assertRejects(
      () => Deno.stat(committed.filePath!),
      Deno.errors.NotFound,
    );
  } finally {
    barrier?.release();
    await s.close();
  }
});

Deno.test('podcast pointer publication failure retains old bytes and retires the unpublished generation', async () => {
  const s = await setup();
  const finish = s.store.podcasts.finish;
  try {
    const channel = await s.add();
    const [fresh] = await s.podcasts.episodes(channel.id);
    await s.podcasts.download(fresh.id);
    await s.podcasts.idle();
    const committed = await assertPlayable(s, fresh.id, s.audio);
    s.store.podcasts.finish = (id, result) => {
      if (result.status === 'completed') {
        return Promise.reject(
          new Error('Injected pointer publication failure'),
        );
      }
      return finish(id, result);
    };
    await s.podcasts.download(fresh.id);
    await s.podcasts.idle();
    const failed = await assertPlayable(s, fresh.id, s.audio);
    assertEquals(failed.status, 'error');
    assertEquals(failed.filePath, committed.filePath);
    const names = [];
    for await (
      const entry of Deno.readDir(`${s.dataDir}/podcasts/${channel.id}`)
    ) {
      if (entry.name.startsWith(fresh.id)) names.push(entry.name);
    }
    assertEquals(names, [committed.filePath!.split('/').pop()]);
  } finally {
    s.store.podcasts.finish = finish;
    await s.close();
  }
});

Deno.test('podcast bytes switch only after the store publishes the renamed generation', async () => {
  const s = await setup();
  const finish = s.store.podcasts.finish;
  const publishing = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  try {
    const channel = await s.add();
    const [fresh] = await s.podcasts.episodes(channel.id);
    await s.podcasts.download(fresh.id);
    await s.podcasts.idle();
    const committed = await assertPlayable(s, fresh.id, s.audio);
    const next = await Deno.readFile(`${fixture}/02 - Second Song.mp3`);
    s.audioResponse(next);
    s.store.podcasts.finish = async (id, result) => {
      if (result.status === 'completed') {
        publishing.resolve(result.path);
        await release.promise;
      }
      await finish(id, result);
    };
    await s.podcasts.download(fresh.id);
    const path = await publishing.promise;
    assert(path !== committed.filePath);
    assertEquals(await Deno.readFile(path), next);
    assertEquals(
      (await assertPlayable(s, fresh.id, s.audio)).filePath,
      committed.filePath,
    );
    release.resolve();
    await s.podcasts.idle();
    assertEquals((await assertPlayable(s, fresh.id, next)).filePath, path);
    await assertRejects(
      () => Deno.stat(committed.filePath!),
      Deno.errors.NotFound,
    );
  } finally {
    release.resolve();
    s.store.podcasts.finish = finish;
    await s.close();
  }
});

Deno.test('unreadable podcast publication state defers retirement without changing completed status and recovers on restart', async () => {
  const s = await setup();
  const finish = s.store.podcasts.finish;
  // Its answer decides about the older file.
  const { forWriting } = s.store.podcasts;
  const { episode } = forWriting;
  let unreadable = false;
  try {
    const channel = await s.add();
    const [fresh] = await s.podcasts.episodes(channel.id);
    await s.podcasts.download(fresh.id);
    await s.podcasts.idle();
    const committed = await assertPlayable(s, fresh.id, s.audio);
    forWriting.episode = (id) => {
      if (unreadable) return Promise.reject(new Error('Injected read failure'));
      return episode(id);
    };
    s.store.podcasts.finish = async (id, result) => {
      await finish(id, result);
      if (result.status === 'completed') unreadable = true;
    };
    s.events.length = 0;
    await s.podcasts.download(fresh.id);
    await s.podcasts.idle();
    expectPodcastPublication(s, channel.id, [[fresh.id], [fresh.id]]);
    unreadable = false;
    s.store.podcasts.finish = finish;
    forWriting.episode = episode;
    const published = await assertPlayable(s, fresh.id, s.audio);
    assertEquals(published.status, 'completed');
    assertEquals(published.errorMessage, null);
    assert(published.filePath !== committed.filePath);
    assertEquals(await Deno.readFile(committed.filePath!), s.audio);
    await s.restart(true);
    assertEquals(
      (await assertPlayable(s, fresh.id, s.audio)).filePath,
      published.filePath,
    );
    await assertRejects(
      () => Deno.stat(committed.filePath!),
      Deno.errors.NotFound,
    );
  } finally {
    unreadable = false;
    await s.close();
  }
});

Deno.test('podcast retention counts a committed copy whose latest replacement failed', async () => {
  const s = await setup();
  try {
    s.feed(feed(item(1) + item(2), false));
    const channel = await s.add();
    const rows = await s.podcasts.episodes(channel.id);
    for (const row of rows) await s.podcasts.download(row.id);
    await s.podcasts.idle();
    const older = (await s.podcasts.episode(rows[1].id))!;
    s.audioResponse(s.audio, 404);
    await s.podcasts.download(rows[0].id);
    await s.podcasts.idle();
    await s.state.set('podcasts.keepEpisodes', '1');
    await s.podcasts.idle();
    const newest = await assertPlayable(s, rows[0].id, s.audio);
    assertEquals(newest.status, 'error');
    assertEquals((await s.podcasts.episode(older.id))?.status, 'deleted');
    await assertRejects(() => Deno.stat(older.filePath!), Deno.errors.NotFound);
  } finally {
    await s.close();
  }
});

Deno.test('podcast retention keeps the older download when the newest file was removed externally', async () => {
  const s = await setup();
  try {
    s.feed(feed(item(1) + item(2), false));
    const channel = await s.add();
    const rows = await s.podcasts.episodes(channel.id);
    for (const row of rows) await s.podcasts.download(row.id);
    await s.podcasts.idle();
    const newest = await assertPlayable(s, rows[0].id, s.audio);
    await Deno.remove(newest.filePath!);
    await s.state.set('podcasts.keepEpisodes', '1');
    await s.podcasts.idle();
    await assertPlayable(s, rows[1].id, s.audio);
  } finally {
    await s.close();
  }
});

Deno.test('podcast retention leaves older files alone when the newest file cannot be validated', async () => {
  const s = await setup();
  const lstat = Deno.lstat;
  try {
    s.feed(feed(item(1) + item(2) + item(3), false));
    const channel = await s.add();
    const rows = await s.podcasts.episodes(channel.id);
    for (const row of rows) await s.podcasts.download(row.id);
    await s.podcasts.idle();
    const newest = await assertPlayable(s, rows[0].id, s.audio);
    Deno.lstat = function failNewestValidation(path) {
      if (path === newest.filePath) {
        return Promise.reject(new Deno.errors.PermissionDenied('test lstat'));
      }
      return lstat(path);
    };
    await s.state.set('podcasts.keepEpisodes', '1');
    await s.podcasts.idle();
    await assertPlayable(s, rows[1].id, s.audio);
    await assertPlayable(s, rows[2].id, s.audio);
  } finally {
    Deno.lstat = lstat;
    await s.close();
  }
});

Deno.test('podcast stream follows a new generation when replacement retires its resolved pointer before acquisition', async () => {
  const s = await setup();
  const readEpisode = s.store.podcasts.episode;
  const captured = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let pending: Promise<Response> | undefined;
  try {
    const channel = await s.add();
    const [episode] = await s.podcasts.episodes(channel.id);
    await s.podcasts.download(episode.id);
    await s.podcasts.idle();
    const old = await assertPlayable(s, episode.id, s.audio);
    s.store.podcasts.episode = async function holdFirstRead(id) {
      s.store.podcasts.episode = readEpisode;
      const row = await readEpisode(id);
      captured.resolve();
      await proceed.promise;
      return row;
    };
    pending = s.call('stream', `&id=${old.streamId}&format=raw`);
    await captured.promise;
    const next = await Deno.readFile(`${fixture}/02 - Second Song.mp3`);
    s.audioResponse(next);
    await s.podcasts.download(episode.id);
    await s.podcasts.idle();
    await assertRejects(() => Deno.stat(old.filePath!), Deno.errors.NotFound);
    proceed.resolve();
    const response = await pending;
    assertEquals(response.status, 200);
    assertEquals(new Uint8Array(await response.arrayBuffer()), next);
  } finally {
    proceed.resolve();
    const response = await pending?.catch(() => undefined);
    if (response?.body && !response.bodyUsed) await response.body.cancel();
    s.store.podcasts.episode = readEpisode;
    await s.close();
  }
});

Deno.test('podcast retention and explicit deletion cancel held replacements without resurrection', async () => {
  for (const action of ['retention', 'episode', 'channel']) {
    const s = await setup();
    let barrier: ReturnType<typeof s.hold> | undefined;
    try {
      s.feed(feed(item(1) + item(2), false));
      const channel = await s.add();
      const rows = await s.podcasts.episodes(channel.id);
      for (const row of rows) await s.podcasts.download(row.id);
      await s.podcasts.idle();
      const committed = await assertPlayable(s, rows[1].id, s.audio);
      barrier = s.hold();
      await s.podcasts.download(committed.id);
      await barrier.started;
      if (action === 'retention') {
        await s.state.set('podcasts.keepEpisodes', '1');
        // This queued command is a barrier after the setting's retention work.
        await s.podcasts.download(rows[0].id);
      } else if (action === 'episode') {
        await s.podcasts.deleteEpisode(committed.id);
      } else {
        await s.podcasts.deleteChannel(channel.id);
      }
      barrier.release();
      await s.podcasts.idle();
      assertEquals(
        (await s.podcasts.episode(committed.id))?.status,
        action === 'channel' ? undefined : 'deleted',
      );
      assertEquals(await s.podcasts.fileSource(committed.streamId!), null);
      await assertRejects(
        () => Deno.stat(committed.filePath!),
        Deno.errors.NotFound,
      );
      const response = await s.call(
        'stream',
        `&id=${committed.streamId}&format=raw`,
      );
      assertEquals((await response.json())['subsonic-response'].error.code, 70);
    } finally {
      barrier?.release();
      await s.close();
    }
  }
});

Deno.test('user-entered LAN feed downloads same-host episodes and artwork without a private-address setting', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore(`${dir}/data`);
  const state = createState(store);
  const audio = await Deno.readFile(`${fixture}/01 - First Song.mp3`);
  const image = await Deno.readFile(`${fixture}/cover.jpg`);
  const hits: string[] = [];
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      hits.push(path);
      if (path === '/feed') {
        return new Response(
          `<rss version="2.0"><channel><title>LAN</title><image><url>/cover.jpg</url></image><item><guid>lan</guid><enclosure url="/episode.mp3" type="audio/mpeg"/></item></channel></rss>`,
        );
      }
      return new Response(path === '/cover.jpg' ? image : audio, {
        headers: {
          'content-type': path === '/cover.jpg' ? 'image/jpeg' : 'audio/mpeg',
        },
      });
    },
  );
  const podcasts = await createPodcasts({
    store,
    state,
    dataDir: `${dir}/data`,
  });
  try {
    await state.set('podcasts.requestsPerMinute', '600000');
    const channel = await podcasts.addChannel(
      `http://127.0.0.1:${server.addr.port}/feed`,
    );
    await podcasts.idle();
    assertEquals(channel.status, 'completed');
    assert(channel.imagePath);
    assertEquals(await Deno.readFile(channel.imagePath), image);
    const [episode] = await podcasts.episodes(channel.id);
    assertEquals(episode.status, 'completed');
    const source = await podcasts.fileSource(episode.streamId!);
    assert(source);
    assertEquals(await Deno.readFile(source.path), audio);
    await source.release();
    assertEquals(hits, ['/feed', '/cover.jpg', '/episode.mp3']);
    await podcasts.close();
    const restarted = await createPodcasts({
      store,
      state,
      dataDir: `${dir}/data`,
    });
    try {
      await restarted.download(episode.id);
      await restarted.idle();
      assertEquals((await restarted.episode(episode.id))?.status, 'completed');
      const restored = await restarted.fileSource(episode.streamId!);
      assert(restored);
      try {
        assertEquals(await Deno.readFile(restored.path), audio);
      } finally {
        await restored.release();
      }
    } finally {
      await restarted.close();
    }
  } finally {
    await podcasts.close();
    await server.shutdown();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('podcast downloads persist probed facts and stream raw, ranges, bitrate, transcode and offsets through the facade without catalog or playback effects', async () => {
  const s = await setup();
  try {
    const channel = await s.add();
    const [fresh] = await s.podcasts.episodes(channel.id);
    assert(!fresh.streamId);
    assertEquals((await s.podcasts.download(fresh.id))?.status, 'downloading');
    await s.podcasts.idle();
    const row = (await s.podcasts.episode(fresh.id))!;
    assertEquals(row.status, 'completed');
    assert(row.streamId && row.filePath);
    assertEquals(await Deno.readFile(row.filePath), s.audio);
    assertEquals(row.size, s.audio.length);
    const probe = await s.media.probe(row.filePath);
    assertEquals(row.duration, probe.durationMs! / 1000);
    assert(row.duration! > 0 && row.duration! < 9999);
    assertEquals(await s.library.getSong(row.id), null);
    assertEquals(await s.library.getSong(row.streamId), null);
    const raw = await s.call('stream', `&id=${row.streamId}&format=raw`);
    assertEquals(raw.status, 200);
    assertEquals(new Uint8Array(await raw.arrayBuffer()), s.audio);
    await decoded(s.media, row.filePath);
    const range = await s.call('stream', `&id=${row.streamId}`, {
      headers: { range: 'bytes=10-99' },
    });
    assertEquals(range.status, 206);
    assertEquals(
      range.headers.get('content-range'),
      `bytes 10-99/${s.audio.length}`,
    );
    assertEquals(
      new Uint8Array(await range.arrayBuffer()),
      s.audio.slice(10, 100),
    );
    const response = await s.call(
      'stream',
      `&id=${row.streamId}&format=opus&maxBitRate=32`,
    );
    assertEquals(response.status, 200);
    assertEquals(response.headers.get('accept-ranges'), 'none');
    const path = `${s.dir}/transcoded.opus`;
    await Deno.writeFile(path, new Uint8Array(await response.arrayBuffer()));
    assertEquals((await s.media.probe(path)).audioCodec, 'opus');
    await decoded(s.media, path);
    const limited = await s.call('stream', `&id=${row.streamId}&maxBitRate=32`);
    const limitedPath = `${s.dir}/limited.mp3`;
    await Deno.writeFile(
      limitedPath,
      new Uint8Array(await limited.arrayBuffer()),
    );
    assert(
      (await s.media.probe(limitedPath)).bitrateKbps! < probe.bitrateKbps!,
    );
    await decoded(s.media, limitedPath);
    const offset = await s.call(
      'stream',
      `&id=${row.streamId}&format=opus&timeOffset=${
        Math.ceil(row.duration!) + 1
      }`,
    );
    assertEquals((await offset.arrayBuffer()).byteLength, 0);
    const head = await s.call('stream', `&id=${row.streamId}&format=opus`, {
      method: 'HEAD',
    });
    assertEquals(head.status, 200);
    assertEquals((await head.arrayBuffer()).byteLength, 0);
    assertEquals(await s.nowPlaying.list(), []);
    assertEquals(await rawSql(s.store).all('SELECT * FROM listens'), []);
    assertEquals((await (await s.ownPlayer()).json()).state, 'stop');
    await s.podcasts.refresh(channel.id);
    assertEquals(
      (await s.podcasts.episode(row.id))?.duration,
      row.duration,
      'refresh preserves measured duration',
    );
    const hits = s.hits.filter((path) => path.endsWith('.mp3')).length;
    assertEquals((await s.podcasts.download(row.id))?.status, 'downloading');
    await s.podcasts.idle();
    const repeated = (await s.podcasts.episode(row.id))!;
    assertEquals(repeated.status, 'completed');
    assertEquals(await Deno.readFile(repeated.filePath!), s.audio);
    assertEquals(
      s.hits.filter((path) => path.endsWith('.mp3')).length,
      hits + 1,
    );
  } finally {
    await s.close();
  }
});

Deno.test('podcast auto-download selects the newest window, honors zero and does not backfill deleted or completed newest episodes', async () => {
  const s = await setup(null);
  try {
    assertEquals(await s.state.getTyped('podcasts.autoDownloadNewest'), 1);
    assertEquals(await s.state.getTyped('podcasts.keepEpisodes'), 0);
    s.feed(feed(item(1) + item(2) + item(3)));
    const channel = await s.add();
    await s.podcasts.idle();
    let rows = await s.podcasts.episodes(channel.id);
    assertEquals(rows.map((r) => r.status), ['completed', 'new', 'new']);
    await s.podcasts.deleteEpisode(rows[0].id);
    await s.podcasts.refresh(channel.id);
    await s.podcasts.idle();
    assertEquals((await s.podcasts.episodes(channel.id)).map((r) => r.status), [
      'deleted',
      'new',
      'new',
    ]);
    await s.state.set('podcasts.autoDownloadNewest', '2');
    s.feed(feed(item(1) + item(2) + item(3) + item(4) + item(5)));
    await s.podcasts.refresh(channel.id);
    await s.podcasts.idle();
    rows = await s.podcasts.episodes(channel.id);
    assertEquals(rows.map((r) => r.status), [
      'completed',
      'completed',
      'deleted',
      'new',
      'new',
    ]);
    await s.state.set('podcasts.autoDownloadNewest', '0');
    s.feed(feed(item(6)));
    await s.podcasts.refresh(channel.id);
    await s.podcasts.idle();
    assertEquals((await s.podcasts.episodes(channel.id))[0].status, 'new');
  } finally {
    await s.close();
  }
});

Deno.test('podcast queue persists interrupted intent and restarts from scratch with one file worker', async () => {
  const s = await setup();
  let barrier: ReturnType<typeof s.hold> | undefined;
  try {
    s.feed(feed(item(1) + item(2), false));
    const channel = await s.add();
    const rows = await s.podcasts.episodes(channel.id);
    barrier = s.hold();
    await s.podcasts.download(rows[0].id);
    await barrier.started;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const queued = await Promise.race([
        s.podcasts.download(rows[1].id),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error('Second intent blocked behind active transfer')),
            3000,
          );
        }),
      ]);
      assertEquals(queued?.status, 'downloading');
    } finally {
      clearTimeout(timer);
    }
    assertEquals(
      s.hits.filter((path) => /\.mp3$/.test(path)).length,
      1,
      'one transfer while the other intent is persisted',
    );
    const closing = s.podcasts.close();
    barrier.release();
    await closing;
    assertEquals((await s.podcasts.episodes(channel.id)).map((r) => r.status), [
      'downloading',
      'downloading',
    ]);
    const dir = `${s.dataDir}/podcasts/${channel.id}`;
    await Deno.writeTextFile(
      `${dir}/${rows[0].id}.download.stale.part`,
      'interrupted bytes',
    );
    await s.restart(true);
    await s.podcasts.idle();
    for (const row of await s.podcasts.episodes(channel.id)) {
      assertEquals(row.status, 'completed');
      assertEquals(await Deno.readFile(row.filePath!), s.audio);
    }
    const names = [];
    for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    assertEquals(names.length, 2);
    assert(names.every((name) => name.endsWith('.mp3')));
    assertEquals(s.hits.filter((path) => /\.mp3$/.test(path)).length, 3);
  } finally {
    barrier?.release();
    await s.close();
  }
});

Deno.test('podcast keep policy is live, newest-first and restricted to owned podcast files', async () => {
  const s = await setup();
  try {
    s.feed(feed(item(1) + item(2) + item(3), false));
    const channel = await s.add();
    const rows = await s.podcasts.episodes(channel.id);
    await Promise.all(rows.map((r) => s.podcasts.download(r.id)));
    await s.podcasts.idle();
    const before = await s.podcasts.episodes(channel.id);
    const outside = `${s.dir}/library-sentinel.mp3`;
    await Deno.writeFile(outside, s.audio);
    await s.store.podcasts.finish(rows[2].id, {
      status: 'completed',
      path: outside,
      contentType: 'audio/mpeg',
      size: s.audio.length,
      duration: 1,
    });
    await s.state.set('podcasts.keepEpisodes', '1');
    await s.podcasts.idle();
    assertEquals((await s.podcasts.episodes(channel.id)).map((r) => r.status), [
      'completed',
      'deleted',
      'deleted',
    ]);
    await assertRejects(
      () => Deno.stat(before[1].filePath!),
      Deno.errors.NotFound,
    );
    assertEquals(await Deno.readFile(outside), s.audio);
    assertEquals(await Deno.readFile(before[0].filePath!), s.audio);
    await s.podcasts.refresh(channel.id);
    assertEquals((await s.podcasts.episodes(channel.id))[2].status, 'deleted');
  } finally {
    await s.close();
  }
});

Deno.test('podcast deletion cancels active downloads, revokes streams and removes channel files without resurrection', async () => {
  const s = await setup();
  let barrier: ReturnType<typeof s.hold> | undefined;
  const releaseProbe = Promise.withResolvers<void>();
  try {
    const channel = await s.add();
    const [row] = await s.podcasts.episodes(channel.id);
    barrier = s.hold();
    await s.podcasts.download(row.id);
    await barrier.started;
    const deleting = s.podcasts.deleteEpisode(row.id);
    barrier.release();
    assertEquals(await deleting, true);
    await s.podcasts.idle();
    assertEquals((await s.podcasts.episode(row.id))?.status, 'deleted');
    await s.podcasts.download(row.id);
    await s.podcasts.idle();
    const downloaded = (await s.podcasts.episode(row.id))!;
    assertEquals(downloaded.status, 'completed');
    await s.podcasts.deleteEpisode(row.id);
    await assertRejects(
      () => Deno.stat(downloaded.filePath!),
      Deno.errors.NotFound,
    );
    const response = await s.call('stream', `&id=${downloaded.streamId}`);
    assertEquals((await response.json())['subsonic-response'].error.code, 70);
    await s.podcasts.refresh(channel.id);
    assertEquals((await s.podcasts.episode(row.id))?.status, 'deleted');
    const probing = Promise.withResolvers<void>();
    const probe = s.media.probe;
    s.media.probe = async (path) => {
      const facts = await probe(path);
      probing.resolve();
      await releaseProbe.promise;
      return facts;
    };
    await s.podcasts.download(row.id);
    await probing.promise;
    await s.podcasts.deleteChannel(channel.id);
    releaseProbe.resolve();
    await s.podcasts.idle();
    await assertRejects(
      () => Deno.stat(`${s.dataDir}/podcasts/${channel.id}`),
      Deno.errors.NotFound,
    );
    assertEquals(await s.podcasts.episode(row.id), null);
    assertEquals(await s.podcasts.deleteEpisode(row.id), false);
    assertEquals(await s.podcasts.deleteChannel(channel.id), false);
  } finally {
    releaseProbe.resolve();
    barrier?.release();
    await s.close();
  }
});

Deno.test('podcast channel image downloads once, survives reopen and uses real artwork resize/cache through getCoverArt', async () => {
  const s = await setup();
  try {
    const channel = await s.add();
    assert(channel.imagePath);
    const get = () => s.call('getCoverArt', `&id=${channel.id}&size=16`);
    const first = await get();
    const resized = new Uint8Array(await first.arrayBuffer());
    const dimensions = imageHeader(resized)!;
    assertEquals(Math.max(dimensions.width, dimensions.height), 16);
    const cached = await get();
    assertEquals(cached.headers.get('x-artwork-cache'), 'hit');
    assertEquals(new Uint8Array(await cached.arrayBuffer()), resized);
    await s.podcasts.refresh(channel.id);
    assertEquals(s.hits.filter((p) => p === '/cover.jpg').length, 1);
    await s.restart(true);
    const original = await s.call('getCoverArt', `&id=${channel.id}`);
    assertEquals(new Uint8Array(await original.arrayBuffer()), s.picture);
  } finally {
    await s.close();
  }
});

Deno.test('podcast image validation rejects non-images and honors the shared lookup byte cap', async () => {
  const s = await setup();
  try {
    s.image('text/html');
    const channel = await s.add();
    assertEquals(channel.imagePath, null);
    s.image('image/jpeg', new TextEncoder().encode('not an image'));
    await s.podcasts.refresh(channel.id);
    assertEquals((await s.podcasts.channels())[0].imagePath, null);
    await s.state.set('lookups.imageMaxMegabytes', '1');
    s.image('image/jpeg', new Uint8Array(1024 * 1024 + 1));
    await s.podcasts.refresh(channel.id);
    assertEquals((await s.podcasts.channels())[0].imagePath, null);
    s.image('image/jpeg');
    await s.podcasts.refresh(channel.id);
    assert((await s.podcasts.channels())[0].imagePath);
  } finally {
    await s.close();
  }
});

Deno.test('podcast enclosure caps, HTTP failures, invalid audio and hostile file/private/redirect URLs are visible errors without publication', async () => {
  const s = await setup();
  try {
    s.feed(feed(item(1), false));
    const channel = await s.add();
    const [row] = await s.podcasts.episodes(channel.id);
    const run = async (url: string, expected: RegExp) => {
      const original = (await s.store.podcasts.episode(row.id))!;
      await s.store.podcasts.saveFeed(channel.id, {
        title: null,
        description: null,
        imageUrl: null,
        episodes: [{ ...original, enclosureUrl: url }],
      }, Date.now());
      await s.podcasts.download(row.id);
      await s.podcasts.idle();
      const result = (await s.podcasts.episode(row.id))!;
      assertEquals(result.status, 'error');
      assert(expected.test(result.errorMessage!), result.errorMessage!);
      assertEquals(result.filePath, null);
      assert(!result.streamId);
    };
    await s.state.set('podcasts.maxEpisodeMegabytes', '0.001');
    await run('https://files.test/1.mp3', /size cap/);
    await s.state.set('podcasts.maxEpisodeMegabytes', '1024');
    s.audioResponse(s.audio, 404);
    await run('https://files.test/1.mp3', /HTTP 404/);
    s.audioResponse(new TextEncoder().encode('not audio'));
    await run('https://files.test/1.mp3', /no readable audio/);
    s.audioResponse(s.audio);
    const before = s.hits.length;
    await run('file:///etc/passwd', /Host not granted/);
    await run('http://127.0.0.1/private.mp3', /destination refused/);
    assertEquals(s.hits.length, before);
    await run('https://files.test/redirect.mp3', /destination refused/);
    assert(!s.hits.includes('/private.mp3'));
    const names = [];
    for await (
      const entry of Deno.readDir(`${s.dataDir}/podcasts/${channel.id}`)
    ) names.push(entry.name);
    assertEquals(names, []);
  } finally {
    await s.close();
  }
});

Deno.test('podcast episode completes when its body outlives the request timeout', async () => {
  const s = await setup();
  try {
    s.feed(feed(item(1), false));
    const channel = await s.add();
    const [row] = await s.podcasts.episodes(channel.id);
    await s.state.set('podcasts.requestTimeoutSeconds', '1');
    const half = Math.floor(s.audio.length / 2);
    s.audioStream(() =>
      new ReadableStream({
        async start(controller) {
          controller.enqueue(s.audio.slice(0, half));
          // Armed after the request's own limit of the same length, so that
          // limit has always passed before the rest is sent.
          await new Promise((resolve) => setTimeout(resolve, 1000));
          controller.enqueue(s.audio.slice(half));
          controller.close();
        },
      })
    );
    await s.podcasts.download(row.id);
    await s.podcasts.idle();
    const result = (await s.podcasts.episode(row.id))!;
    assertEquals(result.errorMessage, null);
    assertEquals(result.status, 'completed');
    assertEquals(result.size, s.audio.length);
    assertEquals(await Deno.readFile(result.filePath!), s.audio);
    assertEquals(s.hits.filter((path) => path === '/1.mp3').length, 1);
  } finally {
    await s.close();
  }
});

Deno.test('podcast episode that stalls mid-body ends in the error state without a file', async () => {
  const s = await setup();
  try {
    s.feed(feed(item(1), false));
    const channel = await s.add();
    const [row] = await s.podcasts.episodes(channel.id);
    await s.state.set('lookups.bodyIdleSeconds', '0.05');
    s.audioStream(() =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(s.audio.slice(0, 1024));
        },
      })
    );
    await s.podcasts.download(row.id);
    await s.podcasts.idle();
    const result = (await s.podcasts.episode(row.id))!;
    assertEquals(result.status, 'error');
    assertEquals(result.errorMessage, 'Lookup body idle timed out');
    assertEquals(result.filePath, null);
    assertEquals(
      [...Deno.readDirSync(`${s.dataDir}/podcasts/${channel.id}`)],
      [],
    );
  } finally {
    await s.close();
  }
});

Deno.test('podcast filesystem owner refuses symlink escapes for writes and stored source reads', async () => {
  const s = await setup();
  try {
    s.feed(feed(item(1), false));
    const channel = await s.add();
    const [row] = await s.podcasts.episodes(channel.id);
    const outside = `${s.dir}/outside`;
    await Deno.mkdir(outside);
    await Deno.mkdir(`${s.dataDir}/podcasts`);
    await Deno.symlink(outside, `${s.dataDir}/podcasts/${channel.id}`);
    await s.podcasts.download(row.id);
    await s.podcasts.idle();
    const error = (await s.podcasts.episode(row.id))!;
    assertEquals(error.status, 'error');
    assert(error.errorMessage?.includes('Unsafe podcast directory'));
    const contents = [];
    for await (const entry of Deno.readDir(outside)) contents.push(entry.name);
    assertEquals(contents, []);
    await Deno.remove(`${s.dataDir}/podcasts/${channel.id}`);
    await s.podcasts.download(row.id);
    await s.podcasts.idle();
    const downloaded = (await s.podcasts.episode(row.id))!;
    await Deno.remove(downloaded.filePath!);
    const sentinel = `${outside}/sentinel.mp3`;
    await Deno.writeFile(sentinel, s.audio);
    await Deno.symlink(sentinel, downloaded.filePath!);
    assertEquals(await s.podcasts.fileSource(downloaded.streamId!), null);
    await s.podcasts.deleteEpisode(row.id);
    assertEquals(await Deno.readFile(sentinel), s.audio);
  } finally {
    await s.close();
  }
});

Deno.test('p1 podcast schema upgrades with kept feed rows, image references and download error persistence', async () => {
  const s = await setup();
  try {
    s.feed(feed(item(1), false));
    const channel = await s.add();
    const [row] = await s.podcasts.episodes(channel.id);
    await s.podcasts.download(row.id);
    await s.podcasts.idle();
    await s.podcasts.close();
    for (
      const [table, column] of [
        ['podcast_channels', 'image_path'],
        [
          'podcast_channels',
          'image_source_url',
        ],
        ['podcast_episodes', 'error_message'],
        [
          'podcast_episodes',
          'file_content_type',
        ],
      ]
    ) {
      await rawSql(s.store).run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    await s.restart(true);
    assertEquals((await s.podcasts.episode(row.id))?.guid, row.guid);
    assertEquals(
      (await s.store.podcasts.episode(row.id))?.fileContentType,
      null,
    );
    s.feed(
      feed(item(1).replace('type="audio/mpeg"', 'type="audio/flac"'), false),
    );
    await s.podcasts.refresh(channel.id);
    await assertPlayable(s, row.id, s.audio);
    await s.state.set('podcasts.maxEpisodeMegabytes', '0.001');
    // The reopened service uses its own state object over the same persistent settings.
    await s.podcasts.download(row.id);
    await s.podcasts.idle();
    assertEquals((await s.podcasts.episode(row.id))?.status, 'error');
    await s.restart(true);
    assert(
      (await s.podcasts.episode(row.id))?.errorMessage?.includes('size cap'),
    );
  } finally {
    await s.close();
  }
});
