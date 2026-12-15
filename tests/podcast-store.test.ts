import { assertEquals } from '@std/assert';
import { openStore } from '../src/store/index.ts';
import type { PodcastFeed } from '../src/store/podcasts.ts';

Deno.test('podcast store keeps committed facts independent of attempt status and atomically replaces or deletes them', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-podcast-store-' });
  let store = await openStore(dir);
  try {
    const channel = await store.podcasts.add('https://podcast.test/feed');
    const feed: PodcastFeed = {
      title: 'Show',
      description: null,
      imageUrl: null,
      episodes: [{
        guid: 'one',
        title: 'Episode',
        description: null,
        publishDate: null,
        enclosureUrl: 'https://podcast.test/episode.mp3',
        contentType: 'audio/mpeg',
        enclosureLength: null,
        duration: 9999,
      }],
    };
    await store.podcasts.saveFeed(channel.id, feed, 1);
    const [episode] = await store.podcasts.episodes(channel.id);
    await store.podcasts.finish(episode.id, {
      status: 'error',
      message: 'initial failure',
    });
    assertEquals((await store.podcasts.episode(episode.id))?.filePath, null);
    await store.podcasts.finish(episode.id, {
      status: 'completed',
      path: '/owned/old.mp3',
      contentType: 'audio/mpeg',
      size: 100,
      duration: 12,
    });
    await store.podcasts.queue(episode.id);
    await store.podcasts.saveFeed(channel.id, feed, 2);
    assertEquals((await store.podcasts.episode(episode.id))?.duration, 12);
    await store.podcasts.finish(episode.id, {
      status: 'error',
      message: 'replacement failure',
    });
    await store.podcasts.saveFeed(channel.id, feed, 3);
    await store.close();
    store = await openStore(dir);
    const failed = (await store.podcasts.episode(episode.id))!;
    assertEquals(
      [
        failed.status,
        failed.filePath,
        failed.fileContentType,
        failed.size,
        failed.duration,
        failed.errorMessage,
      ],
      ['error', '/owned/old.mp3', 'audio/mpeg', 100, 12, 'replacement failure'],
    );
    await store.podcasts.finish(episode.id, {
      status: 'completed',
      path: '/owned/new.flac',
      contentType: 'audio/flac',
      size: 200,
      duration: 24,
    });
    const published = (await store.podcasts.episode(episode.id))!;
    assertEquals(
      [
        published.status,
        published.filePath,
        published.fileContentType,
        published.size,
        published.duration,
        published.errorMessage,
      ],
      ['completed', '/owned/new.flac', 'audio/flac', 200, 24, null],
    );
    await store.podcasts.finish(episode.id, { status: 'deleted' });
    const deleted = (await store.podcasts.episode(episode.id))!;
    assertEquals(
      [
        deleted.status,
        deleted.filePath,
        deleted.fileContentType,
        deleted.size,
        deleted.duration,
      ],
      ['deleted', null, null, null, null],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
