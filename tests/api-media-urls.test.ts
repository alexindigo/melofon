import { assertEquals, assertThrows } from '@std/assert';
import { artworkUrl } from '../layers/melofon/artwork.ts';
import {
  episodeStreamUrl,
  songMediaUrls,
} from '../layers/melofon/media-urls.ts';
import { addQueueDestination } from '../layers/melofon/queue-edit.ts';
import { reference } from '../layers/melofon/api/players/%23id/queue/items/post.ts';
import {
  nowPlayingPayload,
  queueMediaPayload,
} from '../layers/melofon/now-playing.ts';

const webMedia = {
  prefix: '',
  artwork() {
    throw new Error('Non-song playback does not resolve artwork');
  },
};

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
    episodeStreamUrl('one/two?#', '/music'),
    '/music/api/v1/podcast-episodes/one%2Ftwo%3F%23/stream',
  );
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
      await queueMediaPayload({ id: 1, reference, facts }, webMedia),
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

Deno.test('now playing keeps household and app facts apart over one shared clock', async () => {
  const shared = {
    reference: { kind: 'station', id: 'radio' },
    facts: {
      kind: 'web',
      title: 'Live',
      artistName: null,
      durationMs: null,
      mode: 'live',
      seekable: false,
      streamTitle: null,
    },
    positionMs: 5,
    positionAtMs: 10,
    startedAtMs: 1,
    reportedAtMs: 2,
    state: 'paused',
    playbackRate: 1,
  } as const;
  const facts = {
    kind: 'station',
    media: {
      title: 'Live',
      artistName: null,
      durationMs: null,
      mode: 'live',
      isSeekable: false,
      streamTitle: null,
    },
    positionMs: 5,
    positionAtMs: 20,
    startedAtMs: 1,
    reportedAtMs: 2,
    playbackRate: 1,
  } as const;
  const household = {
    ...shared,
    kind: 'server',
    playerId: 3,
    playerName: 'Home',
    label: 'Kitchen',
    commander: null,
    speakers: [{ id: 'a', name: 'Kitchen' }],
  } as const;
  const expected = {
    ...facts,
    playbackSource: 'server' as const,
    label: 'Kitchen',
    playerId: '3',
    playerName: 'Home',
    commander: null,
    speakers: [{ id: 'a', name: 'Kitchen' }],
    state: 'paused' as const,
  };
  const row = { ...household, speakers: [...household.speakers] };
  assertEquals(await nowPlayingPayload(row, webMedia, 20), expected);
  assertEquals(
    await nowPlayingPayload({ ...row, stoppedAtBookmark: true }, webMedia, 20),
    { ...expected, state: 'stopped' },
  );
  assertEquals(
    await nowPlayingPayload(
      {
        ...shared,
        kind: 'app',
        userId: 'u',
        username: 'reader',
        client: 'Browser',
        appPlayerId: 4,
      },
      webMedia,
      20,
    ),
    {
      ...facts,
      playbackSource: 'app',
      user: { id: 'u', username: 'reader' },
      client: 'Browser',
      appPlayerId: '4',
      state: 'paused',
    },
  );
});
