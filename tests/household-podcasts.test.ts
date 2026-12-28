import { assert, assertEquals } from '@std/assert';
import type {
  Episode,
  Podcast,
  SavedQueueSnapshot,
} from '../web/src/protocol/types.ts';
import { parsePodcastFeed } from '../src/podcast-feed.ts';
import {
  episodeCode,
  markedMediaCode,
  markedPcm,
  podcastFeed,
} from './household/fixtures.ts';
import { readMark } from './household/checks.ts';
import {
  browserQueueFacts,
  pauseSaved,
  podcastFacts,
  podcastLosses,
  waitForSavedPause,
} from './household/podcast-checks.ts';

Deno.test('household podcasts: local feed publishes real marked enclosure identities and lengths', () => {
  const feed = podcastFeed('http://melofon.home:8002', false);
  assert(feed.includes('/episode-1.flac'));
  assert(feed.includes('<itunes:duration>24</itunes:duration>'));
  assertEquals((feed.match(/<item>/g) ?? []).length, 2);
  assertEquals(
    (podcastFeed('http://melofon.home:8002', true).match(/<item>/g) ?? [])
      .length,
    4,
  );
  const parsed = parsePodcastFeed(feed, 'http://melofon.home:8002/podcast.xml');
  assertEquals(
    parsed.episodes.map(({ guid, enclosureUrl, duration }) => ({
      guid,
      enclosureUrl,
      duration,
    })),
    [
      {
        guid: 'household-episode-1',
        enclosureUrl: 'http://melofon.home:8002/episode-1.flac',
        duration: 24,
      },
      {
        guid: 'household-episode-2',
        enclosureUrl: 'http://melofon.home:8002/episode-2.flac',
        duration: 12,
      },
    ],
  );
  const bytes = markedPcm(episodeCode(2), 2);
  assertEquals(readMark(bytes), { code: 20200, second: 0 });
  assertEquals(readMark(bytes.subarray(44100 * 4)), { code: 20200, second: 1 });
  assertEquals(
    markedMediaCode(
      { kind: 'episode', episode: { title: 'Episode 2' } } as never,
    ),
    20200,
  );
  assertEquals(
    markedMediaCode({ kind: 'song', song: { label: 'Song 02' } } as never),
    1200,
  );
  assertEquals(
    markedMediaCode(
      { kind: 'episode', episode: { title: 'Unknown' } } as never,
    ),
    null,
  );
});

Deno.test('household podcasts: restart ledger preserves subscriptions, episode identities and copies', () => {
  const channels = [{
    id: 'show',
    feedUrl: 'http://melofon.home/feed',
    title: 'Show',
  }] as Podcast[];
  const episodes = [{
    id: 'ep',
    podcastId: 'show',
    title: 'Episode 1',
    status: 'completed',
    streamUrl: '/stream',
  }] as Episode[];
  const before = podcastFacts(channels, episodes);
  assertEquals(podcastLosses(before, structuredClone(before)), []);
  assertEquals(podcastLosses(before, podcastFacts([], episodes)), [
    'podcast subscriptions changed',
  ]);
  assertEquals(
    podcastLosses(
      before,
      podcastFacts(channels, [{
        ...episodes[0],
        streamUrl: null,
        status: 'deleted',
      }]),
    ),
    ['podcast episodes or downloaded copies changed'],
  );
  const removed = podcastFacts(channels, [{
    ...episodes[0],
    streamUrl: null,
    status: 'deleted',
  }]);
  assertEquals(podcastLosses(removed, structuredClone(removed)), []);
});

Deno.test('household podcasts: standalone media never changes the meaningful saved song queue', () => {
  const before = {
    version: 1,
    queue: { songIds: ['a', 'b', 'a'], currentIndex: 1, positionMs: 1234 },
  } as SavedQueueSnapshot;
  assertEquals(browserQueueFacts(before), {
    songIds: ['a', 'b', 'a'],
    currentIndex: 1,
    positionMs: 1234,
  });
  assertEquals(
    browserQueueFacts({ ...before, version: 9 }),
    browserQueueFacts(before),
  );
  assertEquals(browserQueueFacts({ queue: null, version: 0 }), null);
});

Deno.test('household podcasts: pause ledger waits for acknowledged position, not paused audio', async () => {
  const before = {
    version: 9,
    queue: { songIds: ['a', 'b', 'a'], currentIndex: 0, positionMs: 0 },
  } as SavedQueueSnapshot;
  const acknowledged = {
    ...before,
    version: 10,
    queue: { ...before.queue!, positionMs: 6 },
  };
  assertEquals(pauseSaved(before, before, 6), false);
  assertEquals(pauseSaved(before, { ...before, version: 10 }, 6), false);
  assertEquals(pauseSaved(before, acknowledged, 6.1), true);
  // Natural advance between the first reading and Pause is not lost state.
  assertEquals(
    pauseSaved(before, {
      ...acknowledged,
      queue: { ...acknowledged.queue, currentIndex: 1 },
    }, 6),
    true,
  );
  assertEquals(
    pauseSaved(before, {
      ...acknowledged,
      queue: { ...acknowledged.queue, songIds: ['b', 'a', 'a'] },
    }, 6),
    false,
  );
  assertEquals(pauseSaved(before, { version: 10, queue: null }, 6), false);
  let reads = 0, waits = 0;
  const saved = await waitForSavedPause({
    before,
    positionMs: 6,
    read: () => Promise.resolve(++reads === 1 ? before : acknowledged),
    wait: () => {
      waits++;
      return Promise.resolve();
    },
  });
  assertEquals(saved, acknowledged);
  assertEquals({ reads, waits }, { reads: 2, waits: 1 });
});
