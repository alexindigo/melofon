import { assertEquals } from '@std/assert';
import { eligibleListen } from '../src/nowplaying.ts';

Deno.test('hidden listens use the four-minute bound without inventing a duration', () => {
  const report = { positionMs: 240000, ignoreScrobble: false };
  assertEquals(eligibleListen(report, null, 'melofon', 10, true), {
    source: 'melofon',
    playedAtMs: 10,
  });
  assertEquals(
    eligibleListen(
      { ...report, positionMs: 239999 },
      null,
      'melofon',
      10,
      true,
    ),
    undefined,
  );
  assertEquals(
    eligibleListen(
      { ...report, ignoreScrobble: true },
      null,
      'melofon',
      10,
      true,
    ),
    undefined,
  );
  // Ordinary catalog reports retain the existing unknown-length rule.
  assertEquals(eligibleListen(report, null, 'melofon', 10), undefined);
});

Deno.test('a retained report length uses the normal half-length rule and opt-out', () => {
  const report = { positionMs: 500, ignoreScrobble: false };
  assertEquals(eligibleListen(report, 1000, 'melofon', 10, true), {
    source: 'melofon',
    durationMs: 1000,
    playedAtMs: 10,
  });
  assertEquals(
    eligibleListen({ ...report, positionMs: 499 }, 1000, 'melofon', 10, true),
    undefined,
  );
  assertEquals(
    eligibleListen(
      { ...report, ignoreScrobble: true },
      1000,
      'melofon',
      10,
      true,
    ),
    undefined,
  );
  assertEquals(eligibleListen(report, 0, 'melofon', 10, true), undefined);
});
