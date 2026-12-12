import { assertEquals, assertThrows } from '@std/assert';
import { ignoreScrobbleFor } from '../layers/melofon/playback-report.ts';

Deno.test('native recordListen is opt-out and maps to the core scrobble flag', () => {
  assertEquals(ignoreScrobbleFor(undefined), false);
  assertEquals(ignoreScrobbleFor(true), false);
  assertEquals(ignoreScrobbleFor(false), true);
  for (const value of [null, 'false', 0]) {
    assertThrows(() => ignoreScrobbleFor(value));
  }
});
