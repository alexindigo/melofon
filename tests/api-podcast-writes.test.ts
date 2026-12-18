import { assertEquals } from '@std/assert';
import { createNetwork } from '../src/lookups/net.ts';
import { createPodcasts, type Podcasts } from '../src/podcasts.ts';
import { apiFixture, error, unixMs } from './helpers/api.ts';

const channels = '/api/v1/podcasts';

function podcastApi(
  client: Awaited<ReturnType<typeof apiFixture>>,
  credential: string,
) {
  const headers = { Authorization: `Bearer ${credential}` };
  function post(path: string, body?: unknown) {
    return body === undefined
      ? client.request(path, { method: 'POST', headers })
      : client.json(path, 'POST', body, credential);
  }
  function remove(path: string) {
    return client.request(path, { method: 'DELETE', headers });
  }
  async function create(feedUrl: string) {
    const response = await post(channels, { feedUrl });
    assertEquals(response.status, 201, await response.clone().text());
    assertEquals(response.headers.get('cache-control'), 'private, no-store');
    const { podcast } = await response.json();
    assertEquals(typeof podcast.id, 'string');
    assertEquals(podcast.status, 'completed');
    unixMs(podcast.lastRefreshedAtMs);
    return podcast;
  }
  return { post, remove, create };
}

function feed(title: string) {
  return `<rss version="2.0"><channel><title>${title}</title>
    <item><guid isPermaLink="false">one</guid><title>First episode</title>
    <enclosure url="https://podcast.test/episode.mp3" type="audio/mpeg"/>
    </item></channel></rss>`;
}

Deno.test('native podcast writes validate inputs, accept background work and read back its results', async () => {
  const audio = await Deno.readFile(
    'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3',
  );
  let title = 'Original';
  let releaseFeed = Promise.withResolvers<void>();
  let feedGate: Promise<void> | undefined;
  const downloadGate = Promise.withResolvers<void>();
  const source = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    async (request) => {
      if (new URL(request.url).pathname === '/episode.mp3') {
        await downloadGate.promise;
        return new Response(audio, {
          headers: { 'content-type': 'audio/mpeg' },
        });
      }
      await feedGate;
      return new Response(feed(title));
    },
  );
  let podcasts: Podcasts | undefined;
  let f: Awaited<ReturnType<typeof apiFixture>> | undefined;
  try {
    const client = f = await apiFixture({
      services: async (f) => {
        podcasts = await createPodcasts({
          store: f.store,
          state: f.state,
          dataDir: f.dir,
          notify: f.notify,
          network: createNetwork({
            state: f.state,
            fixtures: {
              'podcast.test': `http://127.0.0.1:${source.addr.port}`,
            },
          }),
        });
        await f.state.set('podcasts.autoDownloadNewest', '0');
        await f.state.set('podcasts.requestsPerMinute', '600000');
        return { podcasts };
      },
    });
    await client.auth.users.create(client.admin.id, {
      username: 'listener',
      password: 'password-listener',
      role: 'user',
    });
    const { credential } = await client.login(
      'bearer',
      'listener',
      'password-listener',
    );
    const { post, remove, create } = podcastApi(client, credential);
    await error(
      await client.json(channels, 'POST', { feedUrl: 'https://podcast.test' }),
      401,
      'unauthenticated',
    );
    for (
      const feedUrl of [
        null,
        42,
        'invalid',
        'file:///feed',
        'https://user@podcast.test',
      ]
    ) {
      await error(
        await post(channels, { feedUrl }),
        400,
        'invalid_field',
        'feedUrl',
      );
    }
    const podcast = await create('https://podcast.test/first#ignored');
    const other = await create('https://podcast.test/second');
    assertEquals(podcast.feedUrl, 'https://podcast.test/first');
    const path = `${channels}/${podcast.id}`;
    const otherPath = `${channels}/${other.id}`;
    assertEquals(
      (await (await client.get(path, credential)).json()).podcast,
      podcast,
    );
    await error(
      await post(`${path}/refresh`, { title: 'ignored' }),
      400,
      'unknown_field',
      'title',
    );
    await error(
      await client.json(`${path}/refresh`, 'POST', undefined, credential),
      400,
      'not_json',
    );
    await error(await post(`${channels}/missing/refresh`), 404, 'not_found');
    const { episodes: [episode] } = await (await client.get(
      `${path}/episodes`,
      credential,
    )).json();
    assertEquals(episode.podcastId, podcast.id);
    const episodePath = `/api/v1/podcast-episodes/${episode.id}`;
    await error(
      await post('/api/v1/podcast-episodes/missing/download', {}),
      404,
      'not_found',
    );
    await error(
      await remove('/api/v1/podcast-episodes/missing/download'),
      404,
      'not_found',
    );

    for (const all of [false, true]) {
      releaseFeed = Promise.withResolvers<void>();
      feedGate = releaseFeed.promise;
      const previous = title;
      title = all ? 'Refreshed all' : 'Refreshed one';
      const response = all
        ? await post(`${channels}/refresh`, {})
        : await post(`${path}/refresh`);
      assertEquals(response.status, 202, await response.clone().text());
      assertEquals(response.headers.get('cache-control'), 'private, no-store');
      assertEquals(await response.json(), { accepted: true });
      assertEquals(
        (await (await client.get(path, credential)).json()).podcast.title,
        previous,
      );
      releaseFeed.resolve();
      await podcasts!.idle();
      assertEquals(
        (await (await client.get(path, credential)).json()).podcast.title,
        title,
      );
      assertEquals(
        (await (await client.get(otherPath, credential)).json()).podcast.title,
        all ? title : 'Original',
      );
    }

    const queued = await post(`${episodePath}/download`, {});
    assertEquals(queued.status, 202, await queued.clone().text());
    assertEquals(queued.headers.get('cache-control'), 'private, no-store');
    assertEquals(await queued.json(), {
      episode: { ...episode, status: 'downloading' },
    });
    downloadGate.resolve();
    await podcasts!.idle();
    assertEquals(
      (await (await client.get(episodePath, credential)).json()).episode.status,
      'completed',
    );
    const deleted = await remove(`${episodePath}/download`);
    assertEquals(deleted.status, 204);
    assertEquals(await deleted.text(), '');
    assertEquals(
      (await (await client.get(episodePath, credential)).json()).episode.status,
      'deleted',
    );
    assertEquals((await remove(path)).status, 204);
    await error(await client.get(path, credential), 404, 'not_found');
    await error(await client.get(episodePath, credential), 404, 'not_found');
    await error(await remove(path), 404, 'not_found');
  } finally {
    releaseFeed.resolve();
    downloadGate.resolve();
    await podcasts?.close();
    await f?.close();
    await source.shutdown();
  }
});
