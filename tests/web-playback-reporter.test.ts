import { assertEquals } from '@std/assert';
import {
  createPlaybackFocus,
  createPlaybackLeadership,
  createPlaybackReporter,
} from '../web/src/client/playback-reporter.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import { playbackChannels, playbackClock } from './helpers/local-playback.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

Deno.test('reporter sequences state, samples position after 30 seconds, and restarts on conflict', async () => {
  const fixture = playbackFixture();
  const clock = playbackClock();
  const reporter = createPlaybackReporter(fixture.api, clock);
  let position = 0;
  const starting = reporter.report('A', 'starting', () => position);
  await settled();
  let request = fixture.take('/me/playback', 'POST');
  assertEquals(request.options.body, {
    songId: 'A',
    run: 1000,
    sequence: 0,
    state: 'starting',
    positionMs: 0,
  });
  request.reject(new ApiError(409, { code: 'playback_conflict' }));
  await settled();
  request = fixture.take('/me/playback', 'POST');
  assertEquals(request.options.body, {
    songId: 'A',
    run: 1001,
    sequence: 0,
    state: 'starting',
    positionMs: 0,
  });
  request.reply({ accepted: true });
  await starting;
  const playing = reporter.report('A', 'playing', () => position);
  await settled();
  fixture.take('/me/playback', 'POST').reply({ accepted: true });
  await playing;
  position = 28000;
  clock.tick(30000);
  await settled();
  request = fixture.take('/me/playback', 'POST');
  assertEquals(request.options.body, {
    songId: 'A',
    run: 1001,
    sequence: 2,
    state: 'playing',
    positionMs: 28000,
  });
  request.reply({ accepted: true });
  const stop = reporter.stop(position, true);
  request = fixture.take('/me/playback', 'POST');
  assertEquals(request.options.keepalive, true);
  assertEquals(request.options.body, {
    songId: 'A',
    run: 1001,
    sequence: 3,
    state: 'stopped',
    positionMs: 28000,
  });
  request.reply({ accepted: true });
  await stop;
  clock.tick(30000);
  assertEquals(fixture.calls.length, 0);
});

Deno.test('audio and video share the election without allowing stale claims or releases to steal focus', async () => {
  const clock = playbackClock();
  const channel = playbackChannels();
  const leadership = createPlaybackLeadership(
    channel(),
    'browser',
    clock,
    () => focus.lose(),
  );
  const focus = createPlaybackFocus(leadership);
  const losses: string[] = [];
  const audio = focus.source(() => losses.push('audio'));
  const video = focus.source(() => losses.push('video'));
  const old = audio.acquire(() => true);
  const latest = video.acquire(() => true);
  clock.tick(150);
  assertEquals(await old, false);
  assertEquals(await latest, true);
  audio.release();
  assertEquals(video.held, true);
  assertEquals(await audio.acquire(() => false), false);
  assertEquals(losses, []);
  assertEquals(await audio.acquire(() => true), true);
  video.release();
  assertEquals([audio.held, video.held], [true, false]);
  assertEquals(losses, ['video']);
  leadership.close();
  focus.lose();
  assertEquals(losses, ['video', 'audio']);
});

Deno.test('an incumbent wins; simultaneous playback claims settle on one tab', async () => {
  const clock = playbackClock();
  const open = playbackChannels();
  const a = createPlaybackLeadership(open(), 'a', clock, () => {});
  const b = createPlaybackLeadership(open(), 'b', clock, () => {});
  const first = b.acquire();
  const second = a.acquire();
  await settled();
  clock.tick(150);
  assertEquals(await first, false);
  assertEquals(await second, true);
  assertEquals([a.held, b.held], [true, false]);
  const challenge = b.acquire();
  await settled();
  await settled();
  assertEquals(await challenge, false);
  a.close();
  const takeOver = b.acquire();
  clock.tick(150);
  assertEquals(await takeOver, true);
  b.close();
});
