import { assertEquals } from '@std/assert';
import { playbackState } from '#melofon/playback-state.ts';

Deno.test('native playback state maps the engine and a retained stop', () => {
  assertEquals(playbackState({ state: 'play' }), 'playing');
  assertEquals(playbackState({ state: 'pause' }), 'paused');
  assertEquals(playbackState({ state: 'stop' }), 'stopped');
  assertEquals(
    playbackState({ state: 'pause', stoppedAtBookmark: true }),
    'stopped',
  );
  assertEquals(
    playbackState({ state: 'paused', stoppedAtBookmark: true }),
    'stopped',
  );
});

Deno.test('native playback state preserves the playback report vocabulary', () => {
  for (const state of ['starting', 'playing', 'paused', 'stopped'] as const) {
    assertEquals(playbackState({ state }), state);
  }
});
