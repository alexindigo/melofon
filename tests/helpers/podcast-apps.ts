import { assert, assertEquals } from '@std/assert';
import { apiFixture } from './api.ts';
import { createPodcasts } from '../../src/podcasts.ts';
import { createPodcastFiles } from '../../src/podcast-files.ts';
import { createLibrary } from '../../src/library.ts';
import { createLibraries } from '../../src/libraries.ts';
import { scanLibrary } from '../../src/scan.ts';
import { createClientQueue } from '../../src/clientqueue.ts';
import { createListens } from '../../src/listens.ts';
import { createNowPlaying } from '../../src/nowplaying.ts';
import { createPlaybackReports } from '../../src/playback-reports.ts';
import { createArtwork } from '../../src/artwork.ts';
import { createStream } from '../../src/stream.ts';
import { createMedia } from '../../src/media.ts';
import { createFileSource } from '../../src/file-source.ts';
import { createPodcastReports } from '../../src/podcast-reports.ts';

/** Actual HTTP hats, authentication, private progress, podcast files and store. */
export async function podcastAppsFixture() {
  let podcasts!: Awaited<ReturnType<typeof createPodcasts>>;
  let reports!: ReturnType<typeof createPlaybackReports>;
  let podcastReports!: ReturnType<typeof createPodcastReports>;
  const f = await apiFixture({
    allLayers: true,
    services: async ({ store, state, cfg, notify, auth, podcastProgress }) => {
      const library = createLibrary(store);
      await createLibraries(store).add(
        'Fixture',
        await Deno.realPath(
          'tests/fixtures/library/Fixture Artist/Fixture Album',
        ),
      );
      await scanLibrary(store);
      podcasts = await createPodcasts({ store, state, dataDir: cfg.dataDir });
      reports = createPlaybackReports({
        library,
        nowPlaying: createNowPlaying(store),
        serverRows: () => [],
      });
      podcastReports = createPodcastReports({
        progress: podcastProgress,
        notify: notify!,
        sessions: auth.sessions,
      });
      return {
        library,
        podcasts,
        playback: reports,
        podcastReports,
        artwork: createArtwork(library, { podcasts, dataDir: cfg.dataDir }),
        stream: createStream(
          createMedia(),
          cfg,
          undefined,
          createFileSource(library, podcasts),
          auth.sessions,
        ),
        clientQueue: createClientQueue(store, notify),
        listens: createListens(store),
      };
    },
  });
  try {
    const bob = await f.auth.users.create(f.admin.id, {
      username: 'bob',
      password: 'password-bob',
      role: 'user',
    });
    const carol = await f.auth.users.create(f.admin.id, {
      username: 'carol',
      password: 'password-carol',
      role: 'user',
    });
    const credentials = {
      admin: (await f.login('bearer')).credential,
      bob: (await f.login('bearer', 'bob', 'password-bob')).credential,
      carol: (await f.login('bearer', 'carol', 'password-carol')).credential,
    };
    const channel = await f.store.podcasts.add('https://podcast.test/feed');
    await f.store.podcasts.saveFeed(channel.id, {
      title: 'Show',
      description: null,
      imageUrl: null,
      episodes: ['one', 'two', 'unknown'].map((guid) => ({
        guid,
        title: guid,
        description: null,
        publishDate: null,
        enclosureUrl: `https://podcast.test/${guid}.mp3`,
        contentType: 'audio/mpeg',
        enclosureLength: null,
        duration: guid === 'unknown' ? null : 1200,
      })),
    }, 1);
    const episodes = (await f.store.podcasts.episodes(channel.id))
      .sort((a, b) => a.guid.localeCompare(b.guid));
    const files = createPodcastFiles(f.cfg.dataDir);
    const copy = async function copy(id: string) {
      const path = await files.path(channel.id, id, 'mp3');
      await Deno.copyFile(
        'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3',
        path,
      );
      const episode = episodes.find((row) => row.id === id)!;
      await f.store.podcasts.finish(id, {
        status: 'completed',
        path,
        contentType: 'audio/mpeg',
        size: (await Deno.stat(path)).size,
        duration: episode.duration,
      });
    };
    for (const episode of episodes) await copy(episode.id);
    type Person = keyof typeof credentials;
    const response = async function response(
      operation: string,
      params: Record<string, string> = {},
      person: Person = 'bob',
      method = 'GET',
    ) {
      const query = new URLSearchParams({
        u: person,
        p: `password-${person}`,
        v: '1.16.1',
        c: 'phone',
        f: 'json',
        ...params,
      });
      return await f.request(
        `/rest/${operation}.view${method === 'GET' ? `?${query}` : ''}`,
        method === 'GET' ? {} : { method, body: query },
      );
    };
    const rest = async function rest(
      operation: string,
      params: Record<string, string> = {},
      person: Person = 'bob',
      method = 'GET',
    ) {
      const r = await response(operation, params, person, method);
      assertEquals(r.status, 200);
      return (await r.json())['subsonic-response'];
    };
    const native = async function native(id: string, person: Person = 'bob') {
      const r = await f.get(
        `/api/v1/podcast-episodes/${id}`,
        credentials[person],
      );
      assert(r.ok, await r.clone().text());
      return (await r.json()).episode;
    };
    const write = async function write(
      id: string,
      body: unknown,
      person: Person = 'bob',
    ) {
      const r = await f.json(
        `/api/v1/podcast-episodes/${id}/progress`,
        'PUT',
        body,
        credentials[person],
      );
      assert(r.ok, await r.clone().text());
      return (await r.json()).progress;
    };
    return {
      f,
      podcasts,
      channel,
      episodes,
      bob,
      carol,
      credentials,
      copy,
      rest,
      response,
      native,
      write,
      async close() {
        await podcastReports.close();
        await reports.close();
        await podcasts.close();
        await f.close();
      },
    };
  } catch (error) {
    await podcastReports.close();
    await reports.close();
    await podcasts.close();
    await f.close();
    throw error;
  }
}
