import { assertEquals, assertRejects } from '@std/assert';
import { createCapabilities } from '../web/src/client/capabilities.ts';
import {
  createLocalPlayer,
  replayGain,
} from '../web/src/client/local-player.ts';
import { createPlaybackReporter } from '../web/src/client/playback-reporter.ts';
import { createSavedQueue } from '../web/src/client/saved-queue.ts';
import type { Song } from '../web/src/protocol/types.ts';
import { playbackChannels, playbackClock } from './helpers/local-playback.ts';
import { playbackFixture } from './helpers/web-playback.ts';

Deno.test('browser registers playable profiles once per session only when absent', async () => {
  const fixture = playbackFixture();
  const caps = createCapabilities(
    fixture.api,
    'Browser',
    (mime) => mime === 'audio/mpeg',
  );
  const start = caps.start();
  assertEquals(caps.start() === start, true);
  fixture.take('/me/playback-capabilities').reply({ capabilities: null });
  await Promise.resolve();
  const put = fixture.take('/me/playback-capabilities', 'PUT');
  assertEquals(put.options.body, {
    name: 'Browser',
    platform: 'Web',
    directPlayProfiles: [{
      containers: ['mp3'],
      audioCodecs: ['mp3'],
      protocols: ['http'],
    }],
    transcodingProfiles: [{
      container: 'mp3',
      audioCodec: 'mp3',
      protocol: 'http',
    }],
  });
  put.reply({ capabilities: put.options.body });
  await start;
  fixture.api.advanceGeneration();
  const again = caps.start();
  fixture.take('/me/playback-capabilities').reply({
    capabilities: put.options.body,
  });
  await again;
  assertEquals(fixture.calls.length, 0);
});

const song = {
  id: 'a',
  label: 'A',
  durationMs: 90_000,
  metadata: { trackGain: 6, trackPeak: 0.8, albumGain: -6, albumPeak: 1 },
  artwork: null,
} as Song;

Deno.test('replay gain honors mode and clips boosts against peak', () => {
  assertEquals(replayGain(song, 'off'), 1);
  assertEquals(replayGain(song, 'track'), 1.25);
  assertEquals(replayGain(song, 'album'), 10 ** (-6 / 20));
});

for (const direct of [true, false]) {
  Deno.test(`local ${direct ? 'direct' : 'transcode'} playback restores and seeks the saved occurrence`, async () => {
    const fixture = playbackFixture();
    const clock = playbackClock();
    const saved = createSavedQueue(fixture);
    let version = 1;
    let sample = 0;
    let url = '';
    let playing = false;
    let deferPosition: ((complete: () => void) => void) | undefined;
    let finishRead: (() => void) | undefined;
    let holdRead = false;
    let ended: (() => void) | undefined;
    const saves: { position: number; keepalive: boolean }[] = [];
    const api = {
      ...fixture.api,
      get generation() {
        return fixture.api.generation;
      },
      request<T>(
        path: string,
        options?: Parameters<typeof fixture.api.request>[1],
      ) {
        const pending = fixture.api.request<T>(path, options);
        const request = fixture.take(path, options?.method ?? 'GET');
        if (path === '/me/queue') {
          const body = request.options.body as {
            songIds: string[];
            currentIndex: number;
            positionMs: number;
          } | undefined;
          if (body) {
            saves.push({
              position: body.positionMs,
              keepalive: !!options?.keepalive,
            });
          }
          const complete = () =>
            request.reply({
              version: body ? ++version : version,
              queue: body ??
                { songIds: ['a', 'a'], currentIndex: 1, positionMs: 3456 },
            });
          if (!body && holdRead) finishRead = complete;
          else if (body && deferPosition) deferPosition(complete);
          else complete();
        } else if (options?.method === 'HEAD') {
          request.reply(undefined, {
            'Accept-Ranges': direct ? 'bytes' : 'none',
            'X-Content-Duration': '89',
          });
        } else request.reply({ accepted: true });
        return pending;
      },
    };
    saved.dispose();
    const queue = createSavedQueue({ ...fixture, api });
    const local = createLocalPlayer({
      api,
      clock,
      saved: queue,
      reporter: createPlaybackReporter(api, clock),
      channel: playbackChannels(),
      tabId: 'a',
      capabilitiesReady: () => Promise.resolve(),
      readSong: () => Promise.resolve(song),
      resolveReferences: () => Promise.resolve(['a']),
      gainMode: () => 'off',
      random: () => 0,
      reportError(error) {
        throw error;
      },
      audio: {
        position: () => sample,
        load(href, at) {
          url = href;
          sample = at;
        },
        seek(at) {
          sample = at;
        },
        play() {
          playing = true;
          return Promise.resolve();
        },
        pause() {
          playing = false;
        },
        clear() {
          playing = false;
          sample = 0;
        },
        volume() {},
        gain() {},
        prepareGain() {},
        listen(receive) {
          ended = () => receive('ended');
          return () => {};
        },
      },
    });
    local.start('user');
    await queue.start();
    assertEquals(local.target.position(clock.now()), 3456);
    const [first, second] = queue.state.entries;
    const localQueue = local.target.queue;
    holdRead = true;
    const refreshing = localQueue.refresh();
    holdRead = false;
    try {
      await assertRejects(
        () => localQueue.remove(first.id),
        Error,
        'Try again',
      );
      await assertRejects(
        async () => await localQueue.move(first.id, 1),
        Error,
        'Try again',
      );
      assertEquals(localQueue.beginDrag(first.id), true);
      await assertRejects(
        async () => await localQueue.drop(second.id),
        Error,
        'Try again',
      );
      assertEquals(localQueue.state.dragging, null);
      assertEquals(saves.length, 0);
    } finally {
      finishRead!();
      await refreshing;
    }
    const claiming = local.target.command('play');
    await local.target.command('pause');
    clock.tick(150);
    await claiming;
    assertEquals(playing, false);
    const start = local.target.command('play');
    clock.tick(150);
    await start;
    assertEquals(playing, true);
    assertEquals(new URL(url).pathname, '/music/api/v1/songs/a/stream');
    assertEquals(
      new URL(url).searchParams.get('startMs'),
      direct ? null : '3000',
    );
    await local.target.seek(7567);
    assertEquals(
      new URL(url).searchParams.get('startMs'),
      direct ? null : '7000',
    );
    assertEquals(local.target.position(clock.now()), direct ? 7567 : 7000);
    const put = Promise.withResolvers<() => void>();
    deferPosition = put.resolve;
    clock.tick(14_999);
    assertEquals(saves.length, 0);
    clock.tick(1);
    assertEquals(saves.at(-1)?.position, direct ? 7567 : 7000);
    const complete = await put.promise;
    deferPosition = undefined;
    sample += 1000;
    const paused = local.target.command('pause');
    assertEquals(playing, false);
    complete();
    await paused;
    assertEquals(queue.state.positionMs, direct ? 8567 : 8000);

    await local.target.setRepeat('single');
    await local.target.command('play');
    function finishTrack() {
      return new Promise<void>((resolve) => {
        const unsubscribe = local.subscribe(({ busy }) => {
          if (!busy) {
            unsubscribe();
            resolve();
          }
        });
        ended!();
      });
    }
    // The catalog can include padding beyond the source duration used to
    // decide whether a transcode is empty. End must still load playable audio.
    await local.target.seek(song.durationMs!);
    assertEquals(
      new URL(url).searchParams.get('startMs'),
      direct ? null : '88000',
    );
    assertEquals(local.target.position(clock.now()), direct ? 89_999 : 88_000);
    await finishTrack();
    assertEquals(playing, true);
    assertEquals(queue.state.currentIndex, 1);
    assertEquals(local.target.position(clock.now()), 0);
    await local.target.setShuffle(true);
    await local.target.setRepeat('off');
    await finishTrack();
    assertEquals(queue.state.currentIndex, 0);
    assertEquals(playing, true);

    const enqueue = local.target.captureQueueTarget()!;
    const secondPut = Promise.withResolvers<() => void>();
    deferPosition = secondPut.resolve;
    clock.tick(15_000);
    deferPosition = undefined;
    sample += 2000;
    const hide = local.pageHide();
    assertEquals(playing, false);
    (await secondPut.promise)();
    await hide;
    assertEquals(saves.at(-1), { position: 2000, keepalive: true });
    api.advanceGeneration();
    local.reset();
    await assertRejects(() => enqueue([{ kind: 'song', id: 'a' }], {}));
    queue.dispose();
  });
}
