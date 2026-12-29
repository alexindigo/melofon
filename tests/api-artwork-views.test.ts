import { assert, assertEquals, assertNotEquals } from '@std/assert';
import {
  type ArtworkDescription,
  type ArtworkRef,
  type ArtworkService,
  createArtwork,
} from '../src/artwork.ts';
import { createLibrary, type Library } from '../src/library.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createPlayers } from '../src/players.ts';
import { createOutputs } from '../src/player.ts';
import { createPersistence } from '../src/persistence.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createPlaybackReports } from '../src/playback-reports.ts';
import {
  createQueueResolver,
  type QueueEntry,
  type QueueMedia,
} from '../src/queue-source.ts';
import { createPodcasts } from '../src/podcasts.ts';
import { createDecisions } from '../src/decisions.ts';
import { imageHash, writeCandidateImage } from '../src/images.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { createApiClient } from '../web/src/client/api.ts';
import { createPlayers as createWebPlayers } from '../web/src/client/players.ts';
import { createQueue } from '../web/src/client/queue.ts';
import { createNowPlaying as createHousehold } from '../web/src/client/now-playing.ts';
import { createArtworkCache } from '../web/src/client/artwork-cache.ts';
import { createState, type StateFactory } from '../web/src/client/state.ts';
import type { EventBus, Invalidations } from '../web/src/client/events.ts';
import { projectEvents } from '../layers/melofon/events.ts';
import { apiFixture } from './helpers/api.ts';
import { pictured } from './helpers/pictured.ts';
import { pixelPng } from './helpers/pixel-image.ts';

const red = pixelPng(1, 1, new Uint8Array([255, 0, 0, 255]));
const black = pixelPng(1, 1, new Uint8Array([0, 0, 0, 255]));
const green = pixelPng(2, 1, new Uint8Array([0, 255, 0, 255, 0, 255, 0, 255]));
const queuePath = '/api/v1/players/1/queue?view=all';

/** Deadlock guard only. All assertions concern ordering before explicit release. */
async function outcome<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('No outcome before barrier release')),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(withPodcast = false) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-artwork-views-' });
  let players!: Awaited<ReturnType<typeof createPlayers>>;
  let persistence!: ReturnType<typeof createPersistence>;
  let reports!: ReturnType<typeof createPlaybackReports>;
  let artwork!: ArtworkService;
  let library!: Library;
  const descriptions: string[][] = [];
  const gates = new Set<() => void>();
  let onDescription: (() => void) | undefined;
  let descriptionGate:
    | { entered: () => void; released: Promise<void> }
    | undefined;
  let podcasts: Awaited<ReturnType<typeof createPodcasts>> | undefined;
  let coverBytes = red, revision = 0;
  const feed = withPodcast
    ? Deno.serve(
      { hostname: '0.0.0.0', port: 0, onListen() {} },
      (request): Response => {
        if (new URL(request.url).pathname.startsWith('/cover')) {
          return new Response(coverBytes, {
            headers: { 'content-type': 'image/png' },
          });
        }
        return new Response(
          `<rss version="2.0"><channel><title>View Show</title><image><url>http://melofon.home:${
            feed!.addr.port
          }/cover-${revision}.png</url></image><item><guid>one</guid><title>View Episode</title><enclosure url="http://melofon.home:${
            feed!.addr.port
          }/episode.mp3" type="audio/mpeg"/></item></channel></rss>`,
        );
      },
    )
    : undefined;
  const f = await apiFixture({
    storeDir: `${root}/data`,
    services: async (f) => {
      for (const name of ['A', 'B']) {
        await pictured(`${root}/music/${name}/song.mp3`, undefined, {
          TIT2: `Song ${name}`,
          TALB: `Album ${name}`,
          TPE1: 'View Artist',
        });
        await Deno.writeFile(
          `${root}/music/${name}/cover.png`,
          name === 'A' ? red : black,
        );
      }
      await createLibraries(f.store).add('Music', `${root}/music`);
      await scanLibrary(f.store);
      library = createLibrary(f.store);
      const pageCovers = library.pageCovers;
      library.pageCovers = async (refs) => {
        descriptions.push([...(refs.songs ?? [])]);
        onDescription?.();
        onDescription = undefined;
        descriptionGate?.entered();
        await descriptionGate?.released;
        return pageCovers(refs);
      };
      const nowPlaying = createNowPlaying(f.store, { state: f.state });
      persistence = createPersistence(f.store);
      reports = createPlaybackReports({
        nowPlaying,
        library,
        notify: f.notify,
        serverRows: () => players.serverRows(),
      });
      if (withPodcast) {
        podcasts = await createPodcasts({
          store: f.store,
          state: f.state,
          dataDir: f.cfg.dataDir,
          notify: f.notify,
        });
        await f.state.set('podcasts.autoDownloadNewest', '0');
      }
      artwork = createArtwork(library, {
        state: f.state,
        dataDir: f.cfg.dataDir,
        facts: f.store.artwork,
        podcasts,
      });
      players = await createPlayers({
        store: f.store,
        persistence,
        outputs: createOutputs({ notify: f.notify }),
        reports,
        notify: f.notify!,
        maxResumeAgeMs: 300000,
        clock: { now: () => 1000000, monotonicNow: () => 0 },
        playback: {
          library,
          nowPlaying,
          cfg: f.cfg,
          state: f.state,
          resolveQueueReference: createQueueResolver({
            getSong: library.getSong,
            getStation: f.store.radio.get,
          }),
        },
      });
      // Optional only for the RED run against the original production service.
      artwork.followQueues?.(() =>
        players.list().map(({ id }) => ({
          playerId: id,
          currentEntryId: players.get(id).playerView().current?.id ?? null,
          items: players.get(id).queueView().items,
        })), f.notify!);
      return { library, artwork, players, playback: players.playback };
    },
  });
  const songs = (await library.listSongs({ size: 20, offset: 0 })).sort((
    a,
    b,
  ) => a.title!.localeCompare(b.title!));
  const credential = (await f.login('bearer')).credential;
  const pending: Promise<unknown>[] = [];
  const read = (path = '/api/v1/players/1') => {
    const work = (async () => {
      const response = await f.get(path, credential);
      assertEquals(response.status, 200, await response.clone().text());
      return response.json();
    })();
    pending.push(work);
    return work;
  };
  const playback = players.get(1);
  const engine = engineForTesting(f.store), exclusive = engine.exclusive;
  const events: {
    types: string[];
    keys: Record<string, string[]> | undefined;
    audience: unknown;
  }[] = [];
  const unwatch = f.notify.subscribe((types, keys, audience) => {
    if (types.includes('queue') && types.includes('player')) {
      events.push({ types, keys, audience });
    }
  });
  return {
    f,
    root,
    songs,
    players,
    playback,
    artwork,
    persistence,
    credential,
    read,
    events,
    descriptions,
    cover: `${root}/music/A/cover.png`,
    descriptionStarted() {
      const entered = Promise.withResolvers<void>();
      onDescription = () => entered.resolve();
      return entered.promise;
    },
    gateDescriptions() {
      const entered = Promise.withResolvers<void>(),
        released = Promise.withResolvers<void>();
      descriptionGate = {
        entered: () => entered.resolve(),
        released: released.promise,
      };
      function release() {
        descriptionGate = undefined;
        gates.delete(release);
        released.resolve();
      }
      gates.add(release);
      return { entered: entered.promise, release };
    },
    async warm() {
      await artwork.idle?.();
      await read();
      await read(queuePath);
      await artwork.idle?.();
      await persistence.drain();
      events.length = 0;
    },
    async holdCommit() {
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      let released = false;
      engine.exclusive = (fn) =>
        exclusive((q) =>
          fn({
            ...q,
            async run(sql) {
              if (sql === 'COMMIT') {
                entered.resolve();
                await release.promise;
              }
              await q.run(sql);
            },
          })
        );
      const write = f.store.state.set('views.held', 'saved');
      await entered.promise;
      return {
        get released() {
          return released;
        },
        async release() {
          released = true;
          release.resolve();
          await write;
          engine.exclusive = exclusive;
        },
      };
    },
    async podcast() {
      assert(podcasts && feed);
      const channel = await podcasts.addChannel(
        `http://melofon.home:${feed.addr.port}/feed`,
      );
      await podcasts.idle();
      const episode =
        (await podcasts.episodePage(channel.id, { offset: 0, limit: 10 }))!
          .rows[0];
      const media: QueueMedia = {
        reference: { kind: 'episode', id: episode.id },
        facts: {
          kind: 'episode',
          channelId: channel.id,
          title: episode.title,
          artistName: channel.title,
          durationMs: 42000,
        },
      };
      return {
        channel,
        episode,
        media,
        async refresh() {
          coverBytes = green;
          revision++;
          await podcasts!.requestRefresh(channel.id);
          await podcasts!.idle();
        },
      };
    },
    async close() {
      gates.forEach((release) => release());
      engine.exclusive = exclusive;
      await Promise.allSettled(pending);
      unwatch();
      await artwork.close?.();
      await players.close();
      await reports.close();
      await podcasts?.close();
      await persistence.close();
      await f.close();
      await feed?.shutdown();
      await Deno.remove(root, { recursive: true });
    },
  };
}

Deno.test('native warm song player, queue page and queue move answer with known cover before held COMMIT', async () => {
  const t = await fixture();
  let held: Awaited<ReturnType<typeof t.holdCommit>> | undefined;
  try {
    await t.playback.queueAdd(t.songs);
    await t.playback.play();
    await t.warm();
    const before = await t.read();
    await t.artwork.idle?.();
    const checks = t.descriptions.length;
    held = await t.holdCommit();
    const checking = t.descriptionStarted();
    assertEquals(
      (await outcome(t.read())).player.current.song.artwork,
      before.player.current.song.artwork,
    );
    await outcome(checking);
    for (let n = 0; n < 10; n++) {
      assertEquals(
        (await outcome(t.read())).player.current.song.artwork,
        before.player.current.song.artwork,
      );
    }
    assertEquals(
      t.descriptions.length,
      checks + 1,
      'ten held answers start one check',
    );
    const page = await outcome(t.read(queuePath));
    assertEquals(
      page.items[0].song.artwork,
      before.player.current.song.artwork,
    );
    const response = await outcome(
      t.f.json(
        `/api/v1/players/1/queue/items/${page.items[1].entryId}`,
        'PATCH',
        { position: 0, expectedVersion: page.version },
        t.credential,
      ),
    );
    assertEquals(response.status, 200, await response.clone().text());
    const body = await response.json();
    assertEquals(body.entry.position, 0);
    assertEquals(body.entry.song.artwork, page.items[1].song.artwork);
    assertEquals(held.released, false);
  } finally {
    await held?.release();
    await t.close();
  }
});

for (
  const change of [
    'manual replacement',
    'manual removal',
    'higher-priority file',
    'new tag picture',
    'accepted candidate',
    'jpeg quality',
    'late preview',
  ] as const
) {
  Deno.test(`native remembered covers: ${change} announces once, replaces facts before event and refetch converges`, async () => {
    const t = await fixture();
    try {
      if (change === 'higher-priority file') {
        await Deno.remove(t.cover);
        await Deno.writeFile(`${t.root}/music/A/cover.webp`, red);
      }
      await t.playback.queueAdd(t.songs.slice(0, 1));
      await t.playback.play();
      await t.warm();
      const before = (await t.read()).player.current.song.artwork;
      assert(before, 'the initial lower-priority cover must be real');
      await t.artwork.idle?.();
      t.events.length = 0;
      if (change === 'manual replacement') await Deno.writeFile(t.cover, green);
      if (change === 'manual removal') await Deno.remove(t.cover);
      if (change === 'higher-priority file') {
        await Deno.writeFile(t.cover, green);
      }
      if (change === 'new tag picture') {
        await pictured(t.songs[0].path, green, {
          TIT2: 'Song A',
          TALB: 'Album A',
          TPE1: 'View Artist',
        });
      }
      if (change === 'accepted candidate') {
        await Deno.remove(t.cover);
        // Accept a real stored candidate through its owner, which materializes it.
        const lib = (await t.f.store.catalog.listLibraries())[0];
        const file = (await writeCandidateImage(lib, green, 'png'))!;
        const [candidate] = await t.f.store.candidates.addCandidates([{
          entityType: 'album',
          entityId: t.songs[0].albumId!,
          kind: 'cover',
          source: 'fixture',
          confidence: 'medium',
          imageHash: file.hash,
          imageExt: file.ext,
          libraryId: lib.id,
          origin: 'http://fixture/cover',
        }]);
        await createDecisions(t.f.store, {
          dataDir: t.f.cfg.dataDir,
          notify: t.f.notify,
        }).accept(candidate.id);
      }
      if (change === 'jpeg quality') {
        await t.f.state.set('artwork.jpegQuality', '40');
      }
      if (change === 'late preview') {
        await t.f.store.artwork.savePreviews(
          new Map([[await imageHash(red), {
            thumbHash: 'late-preview',
            dominantColor: '#ff0000',
          }]]),
        );
      }
      // Owner changes do not refresh the held view. The next response captures
      // the remembered value before it starts a freshness check.
      assertEquals((await t.read()).player.current.song.artwork, before);
      await t.artwork.idle?.();
      assertEquals(t.events, [{
        types: ['queue', 'player', 'nowPlaying'],
        keys: { queue: ['1'], player: ['1'] },
        audience: 'all',
      }]);
      const after = (await t.read()).player.current.song.artwork;
      assertNotEquals(after, before);
      if (change === 'manual removal') assertEquals(after, null);
      if (change === 'late preview') {
        assertEquals(after.version, before.version);
        assertEquals([after.thumbHash, after.dominantColor], [
          'late-preview',
          '#ff0000',
        ]);
      }
      const page = await t.read(queuePath);
      assertEquals(page.items[0].song.artwork, after);
      await t.artwork.idle?.();
      assertEquals(
        t.events.length,
        1,
        'client rereads do not create an announcement loop',
      );
    } finally {
      await t.close();
    }
  });
}

Deno.test('native remembered podcast cover follows a real channel refresh once without refetch loop', async () => {
  const t = await fixture(true);
  try {
    const podcast = await t.podcast();
    await t.playback.queueAddSources([podcast.media]);
    await t.warm();
    const before = (await t.read(queuePath)).items[0].episode.artwork;
    await t.artwork.idle?.();
    t.events.length = 0;
    await podcast.refresh();
    assertEquals((await t.read(queuePath)).items[0].episode.artwork, before);
    await t.artwork.idle?.();
    assertEquals(t.events.length, 1);
    const after = (await t.read(queuePath)).items[0].episode.artwork;
    assertNotEquals(after.version, before.version);
    await t.artwork.idle?.();
    assertEquals(t.events.length, 1);
  } finally {
    await t.close();
  }
});

function cover(ref: ArtworkRef, result: ArtworkDescription) {
  if (result.kind !== 'image') return null;
  const { version, width, height, thumbHash, dominantColor } =
    result.descriptor;
  return {
    url: `/api/v1/artwork/${
      encodeURIComponent(`${ref.kind}:${ref.id}`)
    }?v=${version}`,
    version,
    width,
    height,
    thumbHash: thumbHash ?? null,
    dominantColor: dominantColor ?? null,
  };
}

Deno.test('native cold and warm payload bodies preserve song, episode, station and URL facts', async () => {
  const t = await fixture(true);
  try {
    const podcast = await t.podcast(), song = t.songs[0];
    const station: QueueMedia = {
      reference: { kind: 'station', id: 'radio-safe' },
      facts: {
        kind: 'web',
        url: 'http://private/source',
        title: 'Station',
        artistName: null,
        durationMs: null,
        mode: 'live',
        seekable: false,
        streamTitle: 'Broadcast',
        streamUrl: 'http://private/metadata',
      },
    };
    const url: QueueMedia = {
      reference: { kind: 'url', url: 'http://entered/media' },
      facts: {
        kind: 'web',
        url: 'http://resolved/private',
        title: 'URL title',
        artistName: 'Web artist',
        durationMs: 1234,
        mode: 'finite',
        seekable: true,
        streamTitle: null,
        streamUrl: null,
      },
    };
    const refs: ArtworkRef[] = [{ kind: 'song', id: song.id }, {
      kind: 'podcast',
      id: podcast.channel.id,
    }];
    const descriptions = await t.artwork.describePage(refs);
    const expected = [
      {
        kind: 'song',
        song: {
          id: song.id,
          title: 'Song A',
          label: 'Song A',
          albumId: song.albumId,
          albumName: 'Album A',
          albumLabel: 'Album A',
          artistId: song.artistId,
          artistName: 'View Artist',
          artistLabel: 'View Artist',
          durationMs: song.durationMs,
          isVideo: false,
          streamUrl: `/api/v1/songs/${song.id}/stream`,
          hlsUrl: null,
          artwork: cover(refs[0], descriptions[0]),
        },
      },
      {
        kind: 'episode',
        episode: {
          id: podcast.episode.id,
          title: 'View Episode',
          podcastId: podcast.channel.id,
          podcastTitle: 'View Show',
          durationMs: 42000,
          artwork: cover(refs[1], descriptions[1]),
        },
      },
      {
        kind: 'station',
        media: {
          title: 'Station',
          artistName: null,
          durationMs: null,
          mode: 'live',
          isSeekable: false,
          streamTitle: 'Broadcast',
        },
      },
      {
        kind: 'url',
        media: {
          title: 'URL title',
          artistName: 'Web artist',
          durationMs: 1234,
          mode: 'finite',
          isSeekable: true,
          streamTitle: null,
        },
      },
    ];
    const media: QueueMedia[] = [
      {
        reference: { kind: 'song', id: song.id },
        facts: { kind: 'song', song },
      },
      podcast.media,
      station,
      url,
    ];
    const entries: QueueEntry[] = media.map((m, i) => ({ ...m, id: i + 1 }));
    const gate = t.gateDescriptions();
    // A single synchronous restore snapshot is also the production cold path.
    await t.playback.restore({
      state: 'pause',
      queue: entries,
      currentIndex: 0,
      positionMs: 0,
      repeat: 'off',
      consume: false,
      shuffle: false,
    });
    await outcome(gate.entered);
    const entered = Promise.withResolvers<void>();
    const lastKnown = t.artwork.lastKnown;
    let coldRequests = 0;
    t.artwork.lastKnown = (refs) => {
      if (++coldRequests === 2) entered.resolve();
      return lastKnown(refs);
    };
    let replied = false;
    const reading = t.read(queuePath).then((value) => {
      replied = true;
      return value;
    });
    const playerReading = t.read();
    await outcome(entered.promise);
    assertEquals(
      replied,
      false,
      'cold HTTP reply joins the shared first description',
    );
    gate.release();
    const cold = await reading;
    const coldPlayer = (await playerReading).player;
    assertEquals(coldPlayer.current.song, expected[0].song);
    t.artwork.lastKnown = lastKnown;
    assertEquals(
      cold.items,
      entries.map((entry, i) => ({
        entryId: String(entry.id),
        position: i,
        reference: entry.reference,
        ...expected[i],
      })),
    );
    await t.artwork.idle?.();
    const warm = await t.read(queuePath);
    assertEquals(warm, cold);
    for (let i = 0; i < entries.length; i++) {
      await t.playback.queueClear();
      await t.artwork.idle();
      const firstDescription = t.gateDescriptions();
      await t.playback.restore({
        state: 'pause',
        queue: entries,
        currentIndex: i,
        positionMs: 0,
        repeat: 'off',
        consume: false,
        shuffle: false,
      });
      await outcome(firstDescription.entered);
      const joined = Promise.withResolvers<void>();
      t.artwork.lastKnown = (refs) => {
        joined.resolve();
        return lastKnown(refs);
      };
      const firstRead = t.read();
      if (i < 2) await outcome(joined.promise);
      else {
        // Web leaves need no cover description, even when other queued covers
        // have never been learned and their first page is still blocked.
        await outcome(firstRead);
      }
      firstDescription.release();
      const player = (await firstRead).player;
      t.artwork.lastKnown = lastKnown;
      const { kind, song, episode, media } = player.current;
      assertEquals({
        kind,
        ...(song ? { song } : {}),
        ...(episode ? { episode } : {}),
        ...(media ? { media } : {}),
      }, expected[i]);
      assertEquals(player.current.entryId, String(i + 1));
      await t.artwork.idle();
      const repeated = (await t.read()).player;
      assert(Number.isSafeInteger(repeated.positionAtMs));
      assert(Number.isSafeInteger(repeated.current.positionAtMs));
      // Paused observation clocks are generated per HTTP reply, not artwork
      // facts. Everything else in the entire player body must be identical.
      assertEquals({
        ...repeated,
        positionAtMs: player.positionAtMs,
        current: {
          ...repeated.current,
          positionAtMs: player.current.positionAtMs,
        },
      }, player);
    }
  } finally {
    await t.close();
  }
});

/** Observe real owner updates without polling elapsed time. */
function observations() {
  const listeners = new Set<() => void>();
  const factory: StateFactory = (initial) => {
    const state = createState(initial);
    state.subscribe(() => listeners.forEach((listener) => listener()));
    return state;
  };
  return {
    factory,
    until(check: () => boolean) {
      if (check()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const listener = () => {
          if (check()) {
            listeners.delete(listener);
            resolve();
          }
        };
        listeners.add(listener);
      });
    },
  };
}

Deno.test('a remembered cover change refreshes the open household owner once in the same announcement', async () => {
  const t = await fixture();
  const changed = new Set<(changes: Invalidations) => void>();
  const messages: string[][] = [];
  let observing = false;
  const events: Pick<EventBus, 'onChanged' | 'onReconnect'> = {
    onChanged(fn) {
      changed.add(fn);
      return () => changed.delete(fn);
    },
    onReconnect: () => () => {},
  };
  const off = t.f.notify.subscribe((types, keys) => {
    if (
      observing &&
      types.some((type) => ['queue', 'player', 'nowPlaying'].includes(type))
    ) messages.push([...types]);
    const projected = Object.fromEntries(
      projectEvents(types, keys).map(
        ({ collection, change }) => [collection, change],
      ),
    );
    changed.forEach((listener) => listener(projected));
  });
  let reads = 0;
  const api = createApiClient({
    baseUri: `${t.f.origin}/`,
    onUnauthorized() {
      throw new Error('unexpected sign-out');
    },
    fetch(url, init) {
      const target = new URL(url);
      if (target.pathname.endsWith('/now-playing')) reads++;
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${t.credential}`);
      headers.set('Origin', t.f.origin);
      return t.f.request(target.pathname + target.search, { ...init, headers });
    },
  });
  const observed = observations();
  const household = createHousehold({ api, events, factory: observed.factory });
  try {
    await t.playback.queueAdd(t.songs);
    await t.playback.play();
    await t.warm();
    await household.show(true);
    await t.artwork.idle();
    const before = household.state.entries[0];
    assert(before.kind === 'song' && before.song.artwork);
    t.events.length = 0;
    observing = true;
    await Deno.writeFile(t.cover, green);
    await t.read();
    await t.artwork.idle();
    await outcome(observed.until(() => !household.state.loading));
    assertEquals(
      reads,
      2,
      'the open household view must refetch after the cover changes',
    );
    const after = household.state.entries[0];
    assert(after.kind === 'song' && after.song.artwork);
    assertNotEquals(after.song.artwork.version, before.song.artwork.version);
    assertEquals(t.events.length, 1, 'one changed page makes one announcement');
    assertEquals(messages, [['queue', 'player', 'nowPlaying']]);
    assertEquals(
      projectEvents(t.events[0].types, t.events[0].keys).map((row) =>
        row.collection
      ),
      [
        'queue',
        'players',
        'now-playing',
      ],
    );
    await t.read();
    await t.artwork.idle();
    assertEquals(
      reads,
      2,
      'the freshness check cannot create another refresh round',
    );
    assertEquals(t.events.length, 1);
    assertEquals(messages.length, 1);
  } finally {
    off();
    household.dispose();
    api.advanceGeneration();
    await t.close();
  }
});

Deno.test('real web API/player/queue owners finish reads, volume and Next with covers while real aggregate and COMMIT stay open', async () => {
  const t = await fixture();
  let held: Awaited<ReturnType<typeof t.holdCommit>> | undefined;
  const changed = new Set<(changes: Invalidations) => void>();
  const events: Pick<EventBus, 'onChanged' | 'onReconnect'> = {
    onChanged(fn) {
      changed.add(fn);
      return () => changed.delete(fn);
    },
    onReconnect() {
      return () => {};
    },
  };
  const unwatch = t.f.notify.subscribe((types, keys) => {
    const projected = Object.fromEntries(
      projectEvents(types, keys).map((
        { collection, change },
      ) => [collection, change]),
    );
    changed.forEach((listener) => listener(projected));
  });
  const api = createApiClient({
    baseUri: `${t.f.origin}/`,
    onUnauthorized() {
      throw new Error('unexpected sign-out');
    },
    fetch(url, init) {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${t.credential}`);
      headers.set('Origin', t.f.origin);
      return t.f.request(new URL(url).pathname + new URL(url).search, {
        ...init,
        headers,
      });
    },
  });
  const observed = observations();
  const players = createWebPlayers({
    api,
    events,
    remembered: () => null,
    remember() {},
    factory: observed.factory,
  });
  const queue = createQueue({
    api,
    events,
    covers: createArtworkCache({ api, events }),
    server: () => null,
    readSong() {
      throw new Error('queue page already owns song facts');
    },
    factory: observed.factory,
  });
  const household = createHousehold({ api, events, factory: observed.factory });
  const list = t.f.store.nowPlaying.list;
  const aggregateEntered = Promise.withResolvers<void>();
  t.f.store.nowPlaying.list = (...args) => {
    aggregateEntered.resolve();
    return list(...args);
  };
  let aggregate: Promise<void> | undefined;
  try {
    await t.playback.queueAdd(t.songs);
    await t.playback.play();
    await t.warm();
    await players.start();
    const first = players.state.player!.current!;
    assert(first.kind === 'song' && first.song.artwork);
    const nextArt = (await t.read(queuePath)).items[1].song.artwork;
    await t.artwork.idle?.();
    await t.persistence.drain();
    held = await t.holdCommit();
    aggregate = household.show(true);
    await outcome(aggregateEntered.promise);
    assertEquals(household.state.loading, true);
    await outcome(players.refreshDetail());
    assertEquals(players.state.error, null);
    assertEquals(players.state.player!.current, first);
    players.beginVolume();
    players.setVolume(67);
    players.endVolume();
    await outcome(
      observed.until(() =>
        players.state.player?.volume === 67 &&
        players.state.volumeIntent === null
      ),
    );
    assertEquals(t.playback.playerView().volume, 67);
    const next = players.command('next');
    assertEquals(players.state.busy, true);
    await outcome(next);
    assertEquals(players.state.busy, false);
    assertEquals(players.state.error, null);
    const current = players.state.player!.current!;
    assert(current.kind === 'song');
    assertEquals(current.song.id, t.songs[1].id);
    assertEquals(current.song.artwork, {
      ...nextArt,
      url: new URL(nextArt.url, t.f.origin).href,
    });
    await outcome(queue.show('1', 'all')!);
    assertEquals(queue.state.loading, false);
    assertEquals(queue.state.error, null);
    assertEquals(queue.state.page!.items.length, 2);
    assertEquals(
      household.state.loading,
      true,
      'aggregate is still awaiting database rows',
    );
    assertEquals(held.released, false);
    await held.release();
    held = undefined;
    await aggregate;
    // Next replaces the aggregate read via its existing now-playing event.
    // Observe the current owner, not the superseded show() promise.
    await outcome(observed.until(() => !household.state.loading));
    assertEquals(household.state.loading, false);
    assertEquals(household.state.error, null);
  } finally {
    unwatch();
    await held?.release();
    await aggregate;
    household.dispose();
    players.dispose();
    queue.dispose();
    api.advanceGeneration();
    t.f.store.nowPlaying.list = list;
    await t.close();
  }
});
