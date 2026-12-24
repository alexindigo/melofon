import { assertEquals, assertThrows } from '@std/assert';
import { artworkUrl } from '../layers/melofon/artwork.ts';
import { songMediaUrls } from '../layers/melofon/media-urls.ts';
import { addQueueDestination } from '../layers/melofon/queue-edit.ts';
import { reference } from '../layers/melofon/api/players/%23id/queue/items/post.ts';
import { queueMediaPayload } from '../layers/melofon/now-playing.ts';

Deno.test('native media URLs encode opaque ids and keep the public prefix', () => {
  assertEquals(songMediaUrls('one/two?#', true, '/music'), {
    streamUrl: '/music/api/v1/songs/one%2Ftwo%3F%23/stream',
    hlsUrl: '/music/api/v1/videos/one%2Ftwo%3F%23/hls.m3u8',
  });
  assertEquals(songMediaUrls('plain', false, ''), {
    streamUrl: '/api/v1/songs/plain/stream',
    hlsUrl: null,
  });
  assertEquals(
    artworkUrl({ kind: 'song', id: 'one/two?#' }, 'v+1', '/music'),
    '/music/api/v1/artwork/song%3Aone%2Ftwo%3F%23?v=v%2B1',
  );
});

Deno.test('queue add parses afterEntry without accepting two destinations', () => {
  assertEquals(addQueueDestination({ afterEntry: '42' }), { afterEntry: 42 });
  assertEquals(addQueueDestination({ position: 0 }), { position: 0 });
  assertThrows(function mixedDestination() {
    addQueueDestination({ afterEntry: '42', position: 0 });
  });
});

Deno.test('episode is reserved without relaxing supported reference validation', () => {
  assertEquals(reference({ kind: 'station', id: 'one' }), {
    kind: 'station',
    id: 'one',
  });
  assertThrows(function reservedEpisode() {
    reference({ kind: 'episode', id: 'future-episode' });
  });
  assertThrows(function unexpectedReferenceField() {
    reference({ kind: 'station', id: 'one', path: '' });
  });
});

Deno.test('web playback media kind follows the leaf reference, not the transport mode', async () => {
  const facts = {
    kind: 'web',
    title: 'Live',
    artistName: null,
    durationMs: null,
    mode: 'live',
    seekable: false,
    streamTitle: 'On air',
  } as const;
  const refs = [{ kind: 'station', id: 'radio' }, {
    kind: 'url',
    url: 'http://radio.home/live',
  }] as const;
  for (const reference of refs) {
    assertEquals(
      await queueMediaPayload({ id: 1, reference, facts }, {
        prefix: '',
        artwork() {
          throw new Error('Non-song playback does not resolve artwork');
        },
      }),
      {
        kind: reference.kind,
        media: {
          title: 'Live',
          artistName: null,
          durationMs: null,
          mode: 'live',
          isSeekable: false,
          streamTitle: 'On air',
        },
      },
    );
  }
});
