import { assert } from '@std/assert';
import { apiFixture } from './api.ts';
import { wave } from './concurrent-playback.ts';
import { createPlayers } from '../../src/players.ts';
import { createOutputs } from '../../src/player.ts';
import { createPersistence } from '../../src/persistence.ts';
import { createPlaybackReports } from '../../src/playback-reports.ts';
import { createLibrary } from '../../src/library.ts';
import { createNowPlaying } from '../../src/nowplaying.ts';
import { createQueueResolver } from '../../src/queue-source.ts';
import { createReleaseSet, releaseOrThrow } from '../../src/releases.ts';
import { openStore, type Store } from '../../src/store/index.ts';

export type Api = Awaited<ReturnType<typeof apiFixture>>;

/** Every request uses the real native hat, authentication and canonical service. */
export function caller(f: Api, credential: string) {
  return async (path: string, method = 'GET', body?: unknown) => {
    const response = method === 'GET'
      ? await f.get(`/api/v1${path}`, credential)
      : await f.json(`/api/v1${path}`, method, body, credential);
    const text = await response.text();
    assert(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
}

export async function people(f: Api) {
  const alice = (await f.login('bearer')).credential;
  let bob = (await f.store.users.credentials({ username: 'bob' }))?.user;
  bob ??= await f.auth.users.create(f.admin.id, {
    username: 'bob',
    password: 'password-bob',
    role: 'user',
  });
  const bobCredential =
    (await f.login('bearer', 'bob', 'password-bob')).credential;
  return {
    alice: caller(f, alice),
    bob: caller(f, bobCredential),
    aliceCredential: alice,
    bobCredential,
    aliceId: f.admin.id,
    bobId: bob.id,
  };
}

export const progressPath = (id: string) => `/podcast-episodes/${id}/progress`;
export const episodePath = (id: string) => `/podcast-episodes/${id}`;
export const playerPath = (id = 1) => `/players/${id}`;
type Call = ReturnType<typeof caller>;

export async function position(call: Call, episodeId: string) {
  return (await call(episodePath(episodeId))).episode.progress;
}

export async function add(
  call: Call,
  ids: string[],
  player = 1,
  startPlaying = true,
) {
  return await call(`${playerPath(player)}/queue/items`, 'POST', {
    references: ids.map((id) => ({ kind: 'episode', id })),
    clear: true,
    startPlaying,
  });
}

/** A supplied root belongs to the caller and survives every graph close. */
export async function controlFixture(
  options: { root?: string; existing?: boolean } = {},
) {
  assert(!options.existing || options.root, 'existing graph needs a disk root');
  const dir = options.root ??
    await Deno.makeTempDir({ prefix: 'progress-http-control-' });
  if (!options.existing) {
    await Deno.writeFile(`${dir}/short.wav`, wave(4410, 19));
  }
  let time = 0;
  let players!: Awaited<ReturnType<typeof createPlayers>>;
  let persistence!: ReturnType<typeof createPersistence>;
  let reports!: ReturnType<typeof createPlaybackReports>;
  async function start() {
    const f = await apiFixture({
      storeDir: `${dir}/db`,
      services: async (f) => {
        const library = createLibrary(f.store);
        const nowPlaying = createNowPlaying(f.store);
        persistence = createPersistence(f.store);
        const outputs = createOutputs({ notify: f.notify, persistence });
        reports = createPlaybackReports({
          library,
          nowPlaying,
          notify: f.notify,
          serverRows: () => players.serverRows(),
        });
        players = await createPlayers({
          store: f.store,
          persistence,
          outputs,
          reports,
          notify: f.notify!,
          clock: { now: () => Date.now(), monotonicNow: () => time },
          maxResumeAgeMs: 300000,
          playback: {
            library,
            nowPlaying,
            cfg: {},
            podcastProgress: f.podcastProgress,
            hasEpisodeCopy: async (id) =>
              (await f.store.podcasts.episode(id))?.status === 'completed',
            resolveQueueReference: createQueueResolver({
              getSong: library.getSong,
              getStation: () => Promise.resolve(null),
              getEpisode: async (id) => {
                const row = await f.store.podcasts.episode(id);
                return row && {
                  channelId: row.channelId,
                  title: row.title,
                  artistName: 'Show',
                  durationMs: row.duration === null
                    ? null
                    : row.duration * 1000,
                };
              },
            }),
          },
        });
        return {
          players,
          outputs,
          playback: players.playback,
          podcasts: {
            ...f.store.podcasts,
            deleteChannel: f.store.podcasts.delete,
          },
        };
      },
    });
    const owned = createReleaseSet();
    owned.add('players', players.close);
    owned.add('reports', reports.close, 1);
    owned.add('persistence', persistence.close, 2);
    owned.add('http/progress/store', f.close, 3);
    const close = () =>
      releaseOrThrow(owned, 'Podcast progress HTTP fixture release failed');
    let who: Awaited<ReturnType<typeof people>>;
    try {
      who = await people(f);
    } catch (error) {
      await releaseOrThrow(
        owned,
        'Podcast progress HTTP fixture rollback failed',
        { error },
      );
      throw error;
    }
    return { f, ...who, close };
  }
  let graph = await start();
  let channel;
  let episodes;
  try {
    if (options.existing) {
      channel = (await graph.f.store.podcasts.channels()).find((row) =>
        row.feedUrl === 'https://control.test/feed'
      );
      assert(channel, 'existing channel must not be reseeded');
      episodes = await graph.f.store.podcasts.episodes(channel.id);
      assert(episodes.length === 3, 'existing episodes must not be reseeded');
    } else {
      channel = await graph.f.store.podcasts.add('https://control.test/feed');
      await graph.f.store.podcasts.saveFeed(channel.id, {
        title: 'Show',
        description: null,
        imageUrl: null,
        episodes: ['one', 'two', 'three'].map((guid) => ({
          guid,
          title: guid,
          description: null,
          publishDate: null,
          enclosureUrl: `https://control.test/${guid}.wav`,
          contentType: 'audio/wav',
          enclosureLength: null,
          duration: 3600,
        })),
      }, 1);
      episodes = await graph.f.store.podcasts.episodes(channel.id);
      for (const row of episodes) {
        await graph.f.store.podcasts.finish(row.id, {
          status: 'completed',
          path: `${dir}/short.wav`,
          contentType: 'audio/wav',
          size: 17684,
          duration: 3600,
        });
      }
      await graph.alice('/players', 'POST', { name: 'Other room' });
    }
  } catch (error) {
    await graph.close();
    if (options.root === undefined) await Deno.remove(dir, { recursive: true });
    throw error;
  }
  return {
    get graph() {
      return graph;
    },
    get players() {
      return players;
    },
    channel,
    ids: episodes.map(({ id }) => id),
    advance(ms: number) {
      time += ms;
    },
    async drain() {
      await persistence.drain();
      await graph.f.podcastProgress.drain();
    },
    async reopen(seed: (store: Store) => Promise<void>) {
      await graph.close();
      // All writers are closed before opening this disk through a fresh graph.
      const store = await openStore(`${dir}/db`);
      try {
        await seed(store);
      } finally {
        await store.close();
      }
      graph = await start();
    },
    async close() {
      const { released, failed } = await graph.close();
      if (options.root === undefined) {
        await Deno.remove(dir, { recursive: true });
      }
      return { released, failed };
    },
  };
}
