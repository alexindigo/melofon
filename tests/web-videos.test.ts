import { assert, assertEquals } from '@std/assert';
import { createVideoPlayer } from '../web/src/client/video-player.ts';
import { createVideos } from '../web/src/client/videos.ts';
import type { VideoEvent, VideoPort } from '../web/src/protocol/video.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

const playback = {
  hls: 'http://melofon.home/music/api/v1/videos/v/hls.m3u8',
  audioTracks: [{
    index: 7,
    language: 'en',
    title: null,
    channels: 2,
    codec: 'aac',
  }],
  captions: [],
};

Deno.test('video discovery resolves both opaque resource URLs at the prefixed response URL', async () => {
  const fixture = playbackFixture();
  const videos = createVideos(fixture);
  const read = videos.discover('A/B', new AbortController().signal);
  fixture.take('/videos/A%2FB/playback').reply({
    ...playback,
    hls: 'hls.m3u8?size=640x360',
    captions: [{
      key: 'a',
      href: 'captions?key=a',
      name: 'English',
      format: 'vtt',
      stream: null,
    }],
  });
  const value = await read;
  const base = 'http://melofon.home/music/api/v1/videos/A%2FB';
  assertEquals(value.hls, `${base}/hls.m3u8?size=640x360`);
  assertEquals(value.captions[0].href, `${base}/captions?key=a`);
});

function playerFixture(native: boolean, mse: boolean) {
  let listener: (event: VideoEvent) => void = () => {};
  let position = 0;
  let paused = true;
  let approved = true;
  const loads: {
    url: string;
    position?: number;
    signal?: AbortSignal;
    fatal?: () => void;
  }[] = [];
  const reports: unknown[] = [];
  const api = { generation: 0 };
  const media: VideoPort = {
    nativeHls: () => native,
    mediaSource: () => mse,
    loadNative: (url) => {
      loads.push({ url });
    },
    loadHls: (url, position, signal, fatal) => {
      loads.push({ url, position, signal, fatal });
      return Promise.resolve();
    },
    position: () => position,
    duration: () => 120,
    seek: (value) => {
      position = value;
    },
    play: () => {
      paused = false;
      listener('play');
      listener('playing');
      return Promise.resolve();
    },
    pause: () => {
      paused = true;
    },
    paused: () => paused,
    clear: () => {
      paused = true;
      position = 0;
    },
    listen(next) {
      listener = next;
      return () => {
        listener = () => {};
      };
    },
  };
  const player = createVideoPlayer({
    api,
    discover: () => Promise.resolve(playback),
    reporter: {
      report(id, state, position) {
        reports.push([id, state, position()]);
        return Promise.resolve();
      },
      stop(position) {
        reports.push(['stop', position]);
        return Promise.resolve();
      },
    },
    acquire: (current) => Promise.resolve(current() && approved),
    release() {},
  });
  return {
    player,
    media,
    loads,
    reports,
    api,
    event: (name: VideoEvent) => listener(name),
    deny: () => {
      approved = false;
    },
  };
}

Deno.test('native HLS falls back only after failure, preserves playing/paused position and destroys each old source', async () => {
  const { player, loads, reports, media, event } = playerFixture(true, true);
  const close = player.open('v', media);
  await settled();
  assertEquals(loads, [{ url: playback.hls }]);
  event('metadata');
  await media.play();
  await settled();
  media.seek(9.4);
  event('error');
  assertEquals(loads[1].position, 9.4);
  event('metadata');
  assertEquals(media.paused(), false);
  assertEquals(media.position(), 9.4);
  media.pause();
  event('pause');
  player.selectAudioTrack(2); // Not the demuxer index.
  assertEquals(loads.length, 2);
  player.selectAudioTrack(7);
  assert(loads[1].signal?.aborted);
  loads[1].fatal?.();
  assertEquals(player.state.error, null);
  assertEquals(loads[2].url, `${playback.hls}?audioTrack=7`);
  assertEquals(loads[2].position, 9.4);
  event('metadata');
  assertEquals(media.paused(), true);
  assertEquals(media.position(), 9.4);
  close();
  assert(loads[2].signal?.aborted);
  assertEquals(reports, [
    ['v', 'playing', 0],
    ['v', 'paused', 9400],
    ['v', 'playing', 9400],
    ['v', 'paused', 9400],
    ['stop', 9400],
  ]);
});

Deno.test('video does not load a fallback without MSE or report after a denied claim', async () => {
  const unsupported = playerFixture(false, false);
  unsupported.player.open('v', unsupported.media);
  await settled();
  assert(unsupported.player.state.error instanceof Error);
  assertEquals(unsupported.loads, []);
  unsupported.player.close();

  const playable = playerFixture(false, true);
  playable.player.open('v', playable.media);
  await settled();
  assertEquals(playable.loads[0].position, 0);
  playable.deny();
  playable.event('metadata');
  await playable.media.play();
  await settled();
  assert(playable.player.state.error instanceof Error);
  assertEquals(playable.reports, []);
  assert(playable.media.paused());
  playable.player.close();
});

Deno.test('video ignores a cancelled play after pause, but still reports a current failure', async () => {
  const { player, media, event } = playerFixture(true, true);
  const pending: ((error: DOMException) => void)[] = [];
  const play = media.play;
  player.open('v', {
    ...media,
    play: () => new Promise<void>((_, reject) => pending.push(reject)),
  });
  await settled();
  event('metadata');
  await play();
  await settled();
  assertEquals(pending.length, 1);
  media.pause();
  event('pause');
  pending[0](new DOMException('Interrupted by pause', 'AbortError'));
  await settled();
  assertEquals(player.state.error, null);

  await play();
  // Trigger another resume to cover both the paused and active error paths.
  event('metadata');
  assertEquals(pending.length, 2);
  pending[1](new DOMException('Playback denied', 'NotAllowedError'));
  await settled();
  assert(player.state.error instanceof Error);
  assertEquals(
    player.state.error.message,
    'Could not start video. Try Play again.',
  );
  player.close();
});
