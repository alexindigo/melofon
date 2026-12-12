import { assertEquals, assertThrows } from '@std/assert';
import { artworkUrl } from '../layers/melofon/artwork.ts';
import { songMediaUrls } from '../layers/melofon/media-urls.ts';
import { addQueueDestination } from '../layers/melofon/queue-edit.ts';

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
