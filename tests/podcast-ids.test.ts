import { assertEquals } from '@std/assert';
import { podcastEpisodeId } from '../src/podcasts.ts';
import { appEpisodeId } from '../layers/opensubsonic/podcasts.ts';

Deno.test('episode ID normalization accepts canonical and released alias only', () => {
  for (const id of ['episode-one', 'stream-episode-one']) {
    assertEquals(podcastEpisodeId(id), 'episode-one');
    assertEquals(appEpisodeId(id), 'episode-one');
  }
  for (
    const id of [
      'song',
      'podcast-one',
      'episode-',
      'stream-song',
      'stream-episode-',
    ]
  ) {
    assertEquals(podcastEpisodeId(id), null);
    assertEquals(appEpisodeId(id), null);
  }
});
