// A real podcast service with downloaded WAV episodes for the household
// playback graph: its own feed host, database rows, files and leases.
import { assert } from '@std/assert';
import { concurrentFixture, until, wave } from './concurrent-playback.ts';
import { createArtwork } from '../../src/artwork.ts';
import { createLibrary } from '../../src/library.ts';
import { createNetwork } from '../../src/lookups/net.ts';
import { createPlaybackSource } from '../../src/playback-source.ts';
import { createQueueResolver } from '../../src/queue-source.ts';
import { createPodcasts, type Podcasts } from '../../src/podcasts.ts';

const cover = 'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg';

/** Episode n (from 1) downloads `waves[n - 1]`; later ones have no copy. */
export async function episodeFixture(
  songFrames: [number, number],
  episodeFrames: number[],
  hooks: Omit<
    NonNullable<Parameters<typeof concurrentFixture>[1]>,
    'services'
  > = {},
) {
  const picture = await Deno.readFile(cover);
  const audio = episodeFrames.map((frames, i) => wave(frames, 9000 + i * 900));
  const items = [...audio.keys(), audio.length].map((i) =>
    `<item><guid>${i + 1}</guid><title>Episode ${i + 1}</title><pubDate>${
      new Date(Date.UTC(2026, 9, i + 1)).toUTCString()
    }</pubDate><enclosure url="https://files.test/${
      i + 1
    }.wav" type="audio/wav"/></item>`
  );
  const feed =
    `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Test Show</title><itunes:image href="https://files.test/cover.jpg"/>${
      items.join('')
    }</channel></rss>`;
  const requests: string[] = [];
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === '/feed') return new Response(feed);
      if (path === '/cover.jpg') {
        return new Response(picture, {
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      const bytes = audio[Number(path.slice(1, -4)) - 1];
      return bytes
        ? new Response(bytes, { headers: { 'content-type': 'audio/wav' } })
        : new Response(null, { status: 404 });
    },
  );
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const directory = await Deno.makeTempDir({ prefix: 'episode-queue-' });
  let podcasts!: Podcasts;
  const f = await concurrentFixture(songFrames, {
    ...hooks,
    async services({ store, state, notify }, media) {
      state.declare('podcasts.autoDownloadNewest', {
        type: 'integer',
        default: 1,
        minimum: 0,
      });
      await state.set('podcasts.autoDownloadNewest', '0');
      podcasts = await createPodcasts({
        store,
        state,
        notify,
        media,
        dataDir: directory,
        network: createNetwork({
          state,
          fixtures: { 'feed.test': origin, 'files.test': origin },
        }),
      });
      const library = createLibrary(store);
      const artwork = createArtwork(library, {
        state,
        dataDir: directory,
        facts: store.artwork,
        podcasts,
      });
      return {
        artwork,
        app: {
          podcasts,
          artwork,
        },
        playback: {
          resolveQueueReference: createQueueResolver({
            getSong: library.getSong,
            getStation: () => Promise.resolve(null),
            getEpisode: podcasts.queueFacts,
          }),
          hasEpisodeCopy: podcasts.hasEpisodeCopy,
        },
        sources: createPlaybackSource({
          media,
          acquireEpisode: podcasts.acquireEpisode,
        }),
        close: podcasts.close,
      };
    },
  });
  const releaseAll = async () => {
    try {
      await f.close();
    } finally {
      await server.shutdown();
      await Deno.remove(directory, { recursive: true });
    }
  };
  try {
    await f.initialize();
    await f.server.call('/players/1/speakers/2', 'DELETE');
    const songs = [1, 2].map((id) => {
      const { reference } = f.players.get(id).queueView().items[0];
      assert(reference.kind === 'song');
      return reference;
    });
    await f.server.call('/players/1/queue', 'DELETE');
    const channel = await podcasts.addChannel('https://feed.test/feed');
    const episodes = (await podcasts.episodes(channel.id)).toReversed();
    const download = async (id: string) => {
      await podcasts.download(id);
      await until(async () => {
        const row = await podcasts.episode(id);
        assert(row?.status !== 'error', row?.errorMessage ?? '');
        return row?.status === 'completed';
      });
    };
    for (const { id } of episodes.slice(0, audio.length)) await download(id);
    return {
      f,
      songs,
      channel,
      audio,
      picture,
      requests,
      episodes: episodes.map(({ id }) => ({ kind: 'episode' as const, id })),
      get podcasts() {
        return podcasts;
      },
      download,
      async path(id: string) {
        return (await podcasts.episode(id))!.filePath!;
      },
      add: (references: unknown[], body: Record<string, unknown> = {}) =>
        f.server.call('/players/1/queue/items', 'POST', {
          references,
          ...body,
        }),
      state: () => f.players.get(1).playerView(),
      stopped: () =>
        until(() => f.players.get(1).playerView().state === 'stop'),
      /** Scheduled PCM of every completed stream epoch since the last start. A
       * pause or seek leaves its interrupted epoch out. */
      played() {
        const [receiver] = f.receivers;
        const session = receiver.sessions.at(-1)!;
        const { audio } = f.traces.findLast((t) => t.ports.has(receiver.port))!;
        const records = session.wire.filter(({ kind }) =>
          kind === 'record' || kind === 'flush'
        ).length;
        return audio.scheduledRealAudio(
          session,
          receiver.nowMs(),
          records - audio.epochs.length,
        );
      },
      close: releaseAll,
    };
  } catch (error) {
    await releaseAll();
    throw error;
  }
}
