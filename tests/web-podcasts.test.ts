import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  createPodcasts,
  episodePlaybackStatus,
  episodeStatus,
  podcastFeedUrl,
  resolveEpisode,
} from '../web/src/client/podcasts.ts';
import type {
  Episode,
  Me,
  Podcast,
  Server,
} from '../web/src/protocol/types.ts';
import { playbackFixture } from './helpers/web-playback.ts';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

const feedUrl = 'https://feeds.example/show.xml';
const podcast: Podcast = {
  id: 'show /#',
  title: 'Signal Path',
  feedUrl,
  description: null,
  status: 'completed',
  lastRefreshedAtMs: 100,
  artwork: null,
};
const episode: Episode = {
  id: 'one /#',
  podcastId: podcast.id,
  title: 'First episode',
  description: null,
  status: 'new',
  publishedAtMs: 100,
  durationMs: null,
  artwork: null,
};
const detailPath = `/podcasts/${encodeURIComponent(podcast.id)}`;
const episodes = (offset: number) => `${detailPath}/episodes?offset=${offset}`;
const download = `/podcast-episodes/${encodeURIComponent(episode.id)}/download`;

Deno.test('episode playback copy follows pending intent and resolves the server stream URL', () => {
  assertEquals(
    episodePlaybackStatus('downloading', true).label,
    'Downloading, then playing',
  );
  assertEquals(episodePlaybackStatus('downloading').label, 'Downloading');
  assertEquals(
    resolveEpisode({
      ...episode,
      streamUrl: '/music/api/v1/podcast-episodes/one/stream',
    }, 'http://melofon.home/music/api/v1/podcasts/show/episodes').streamUrl,
    'http://melofon.home/music/api/v1/podcast-episodes/one/stream',
  );
});

Deno.test('episode playback stays unavailable without either server feature', () => {
  const f = playbackFixture();
  let features: string[] = [];
  const owner = createPodcasts({
    ...f,
    account: () => null,
    server: () => ({ api: { version: 1, features } }) as Server,
  });
  assertEquals(owner.canPlay(), false);
  features = ['podcast-episode-stream'];
  assertEquals(owner.canPlay(), false);
  features.push('queue-episodes');
  assertEquals(owner.canPlay(), true);
});

Deno.test('episode Play without a copy requires download permission', () => {
  const f = playbackFixture();
  let account: Me | null = null;
  const features = [
    'podcast-episode-stream',
    'queue-episodes',
    'podcasts-write',
  ];
  const owner = createPodcasts({
    ...f,
    account: () => account,
    server: () => ({ api: { version: 1, features } }) as Server,
  });
  assertEquals(owner.canPlayEpisode(episode), false);
  assertEquals(owner.canPlayEpisode({ ...episode, streamUrl: '/copy' }), true);
  account = { id: 'member' } as Me;
  assertEquals(owner.canPlayEpisode(episode), true);
  features.splice(features.indexOf('podcasts-write'), 1);
  assertEquals(owner.canPlayEpisode(episode), false);
  assertEquals(owner.canPlayEpisode({ ...episode, streamUrl: '/copy' }), true);
  features.splice(features.indexOf('queue-episodes'), 1);
  assertEquals(owner.canPlayEpisode({ ...episode, streamUrl: '/copy' }), false);
});

Deno.test('Web podcasts validates feed URLs and defines all download status labels and actions', () => {
  assertEquals(podcastFeedUrl(` ${feedUrl}#latest `), feedUrl);
  for (
    const url of [
      '/feed',
      'ftp://example.com/rss',
      'http://user@example.com/rss',
    ]
  ) {
    assertThrows(() => podcastFeedUrl(url), Error, 'feed URL');
  }
  assertEquals(
    ([
      'new',
      'downloading',
      'completed',
      'error',
      'deleted',
      'skipped',
    ] as const).map(episodeStatus),
    [
      { label: 'New', action: 'Download' },
      { label: 'Downloading', action: 'Cancel download' },
      { label: 'Downloaded', action: 'Remove download' },
      { label: 'Download failed', action: 'Retry download' },
      { label: 'Download removed', action: 'Download' },
      { label: 'Skipped', action: 'Download' },
    ],
  );
});

Deno.test('Web podcasts pages episodes, reconciles event changes and fences signed-out reads', async () => {
  const f = playbackFixture();
  const owner = createPodcasts({
    ...f,
    account: () => null,
    server: () => null,
  });
  const list = owner.open();
  f.take('/podcasts').reply({ podcasts: [podcast] });
  const channel = owner.openChannel(podcast.id);
  f.take(detailPath).reply({ podcast });
  f.take(episodes(0)).reply({ episodes: [episode], offset: 0, total: 2 });
  await settled();
  assertEquals(list.state.data, [podcast]);
  assertEquals(channel.detail.state.data, podcast);
  const second = { ...episode, id: 'two' };
  const more = channel.episodes.more();
  f.take(episodes(1)).reply({ episodes: [second], offset: 1, total: 2 });
  await more;
  assertEquals(channel.episodes.state.data?.items, [episode, second]);

  const next = { ...episode, status: 'downloading' };
  f.change({ 'podcast-episodes': { ids: [episode.id], aspects: [] } });
  f.take('/podcasts').reply({ podcasts: [podcast] });
  f.take(detailPath).reply({ podcast });
  f.take(episodes(0)).reply({ episodes: [next], offset: 0, total: 2 });
  await settled();
  f.take(episodes(1)).reply({ episodes: [second], offset: 1, total: 2 });
  await settled();
  assertEquals(channel.episodes.state.data?.items, [next, second]);
  assertEquals(channel.episodes.state.busy, false);

  f.change({ podcasts: { ids: '*', aspects: [] } });
  f.take('/podcasts').reply({ podcasts: [podcast] });
  f.take(detailPath).reply({ podcast });
  const pending = f.take(episodes(0));
  f.api.advanceGeneration();
  owner.reset();
  assert(pending.options.signal?.aborted);
  pending.reply({ episodes: [episode], offset: 0, total: 1 });
  await settled();
  assertEquals(channel.episodes.state.data, null);
  channel.dispose();
  list.dispose();
});

Deno.test('a complete episode list is busy only until its event refresh settles', async () => {
  const f = playbackFixture();
  const owner = createPodcasts({
    ...f,
    account: () => null,
    server: () => null,
  });
  const channel = owner.openChannel(podcast.id);
  const rows = Array.from(
    { length: 5 },
    (_, i) => ({ ...episode, id: String(i) }),
  );
  f.take(detailPath).reply({ podcast });
  f.take(episodes(0)).reply({ episodes: rows, offset: 0, total: 5 });
  await settled();
  assertEquals(channel.episodes.state.busy, false);
  f.change({ 'podcast-episodes': { ids: '*', aspects: [] } });
  f.take(detailPath).reply({ podcast });
  const earlier = f.take(episodes(0));
  assertEquals(channel.episodes.state.busy, true);
  assertEquals(channel.episodes.state.data?.items.length, 5);
  f.change({ 'podcast-episodes': { ids: '*', aspects: [] } });
  f.take(detailPath).reply({ podcast });
  const latest = f.take(episodes(0));
  earlier.reply({ episodes: rows, offset: 0, total: 5 });
  await settled();
  assertEquals(channel.episodes.state.busy, true);
  latest.reply({ episodes: rows, offset: 0, total: 5 });
  await settled();
  assertEquals(channel.episodes.state.busy, false);
  assertEquals(channel.episodes.state.data?.items.length, 5);
  channel.dispose();
});

Deno.test('Web podcasts sends only feature-enabled writes with episode IDs and treats refresh as asynchronous', async () => {
  const f = playbackFixture();
  let features: string[] = [];
  const owner = createPodcasts({
    ...f,
    account: () => ({ id: 'member', role: 'user' }) as Me,
    server: () => ({ api: { features } }) as Server,
  });
  const signal = new AbortController().signal;
  await assertRejects(
    () => owner.subscribe(feedUrl, signal),
    Error,
    'unavailable',
  );
  await assertRejects(() => owner.refresh(null, signal), Error, 'unavailable');
  await assertRejects(
    () => owner.remove(podcast.id, signal),
    Error,
    'unavailable',
  );
  await assertRejects(
    () => owner.download(episode.id, true, signal),
    Error,
    'unavailable',
  );
  assertEquals(f.calls.length, 0);
  features = ['podcasts-write'];
  const subscribe = owner.subscribe(`${feedUrl}#episode`, signal);
  const post = f.take('/podcasts', 'POST');
  assertEquals(post.options.body, { feedUrl });
  post.reply({ podcast });
  assertEquals(await subscribe, podcast);
  for (const id of [null, podcast.id]) {
    const refresh = owner.refresh(id, signal);
    f.take(`${id === null ? '/podcasts' : detailPath}/refresh`, 'POST').reply({
      accepted: true,
    });
    await refresh;
  }
  for (const queue of [true, false]) {
    const pending = owner.download(episode.id, queue, signal);
    f.take(download, queue ? 'POST' : 'DELETE').reply(undefined);
    await pending;
  }
  const remove = owner.remove(podcast.id, signal);
  f.take(detailPath, 'DELETE').reply(undefined);
  await remove;
  assertEquals(f.calls.length, 0);
});
