// The household session's checking logic; the session itself is run by hand.
import { assertEquals } from '@std/assert';
import {
  consumedEntriesSurvive,
  createHolds,
  createRandom,
  diskExplains,
  entryCanRepeat,
  growthPerHour,
  judgeProbe,
  persistentLosses,
  playerConditions,
  type PlayerFacts,
  processGrowth,
  readMark,
  restartLosses,
  type Saved,
  savedEntries,
  songCode,
  songPersonalFacts,
} from './household/checks.ts';

Deno.test('household: decoded audio names its song and second', () => {
  const pcm = new Uint8Array(new Int16Array([songCode(7), 93, 0, 0]).buffer);
  assertEquals(readMark(pcm), { code: 1700, second: 93 });
  assertEquals(readMark(new Uint8Array(3)), null);
});

Deno.test('household: a backward position jump is an immediate condition, not a held coincidence', () => {
  const found = playerConditions({
    atMs: 100000,
    intent: 'play',
    settledMs: 6000,
    before: facts({ positionMs: 40000 }),
    now: facts({ positionMs: 10000 }),
    speakers: new Map([['a', { healthy: true, heard: good }]]),
    crossfading: false,
  });
  assertEquals(found.get('position-jump'), 0);
  assertEquals(createHolds().observe(100000, found), ['position-jump']);
});

Deno.test('household: repeating one entry across its duration is not a position jump', () => {
  const before = facts({
    positionMs: 43116,
    durationMs: 45000,
    loopsCurrent: true,
    observedAtMs: 100000,
  });
  const now = facts({
    positionMs: 286,
    durationMs: 45000,
    loopsCurrent: true,
    observedAtMs: 102131,
  });
  const found = (current: PlayerFacts) =>
    playerConditions({
      atMs: 102131,
      intent: 'play',
      settledMs: 60000,
      before,
      now: current,
      speakers: new Map([['a', {
        healthy: true,
        heard: { ...good, second: 0, atMs: 102100 },
      }]]),
      crossfading: false,
    }).has('position-jump');
  assertEquals(found(now), false);
  assertEquals(found({ ...now, loopsCurrent: false }), true);
  assertEquals(found({ ...now, durationMs: 90000 }), true);
  assertEquals(found({ ...now, positionMs: 10000 }), true);
});

Deno.test('household: a shuffled repeat-all round may start with its previous last entry', () => {
  assertEquals(entryCanRepeat('single', false, 8), true);
  assertEquals(entryCanRepeat('all', false, 1), true);
  assertEquals(entryCanRepeat('all', true, 8), true);
  assertEquals(entryCanRepeat('all', false, 8), false);
  assertEquals(entryCanRepeat('off', true, 8), false);
  const found = playerConditions({
    atMs: 1798377700201,
    intent: 'play',
    settledMs: 15926,
    before: facts({
      positionMs: 6346,
      durationMs: 7000,
      observedAtMs: 1798377699151,
    }),
    now: facts({
      positionMs: 1411,
      durationMs: 7000,
      observedAtMs: 1798377700201,
      loopsCurrent: entryCanRepeat('all', true, 8),
    }),
    speakers: new Map([['a', {
      healthy: true,
      heard: {
        code: songCode(1),
        second: 1,
        atMs: 1798377699931,
      },
    }]]),
    crossfading: false,
  });
  assertEquals(found.has('position-jump'), false);
});

Deno.test('household: persistence keeps playlist occurrences, favorites and every acknowledged play', () => {
  const before = {
    playlists: [{ id: 'list', name: 'List', songs: ['a', 'b', 'a'] }],
    favorites: ['a'],
    plays: { a: 2, b: 0 },
  };
  assertEquals(persistentLosses(before, structuredClone(before)), []);
  assertEquals(
    persistentLosses(before, { ...before, plays: { a: 3, b: 0 } }),
    [],
  );
  assertEquals(persistentLosses(before, { ...before, plays: { a: 1, b: 0 } }), [
    'plays for a: 2 -> 1',
  ]);
  assertEquals(persistentLosses(before, { ...before, favorites: [] }), [
    'favorites changed across restart',
  ]);
  assertEquals(
    persistentLosses(before, {
      ...before,
      playlists: [
        { ...before.playlists[0], songs: ['a', 'b'] },
      ],
    }),
    ['playlists changed across restart'],
  );
});

Deno.test('household: favorites and play counts come from nested personal facts, never empty defaults', () => {
  const personal = {
    isStarred: true,
    starredAtMs: 1,
    rating: null,
    playCount: 3,
    lastPlayedAtMs: 2,
  };
  assertEquals(
    songPersonalFacts([
      { id: 'b', personal },
      { id: 'a', personal: { ...personal, isStarred: false, playCount: 1 } },
    ]),
    { favorites: ['b'], plays: { b: 3, a: 1 } },
  );
});

Deno.test('household: a seed repeats its choices', () => {
  const run = (seed: number) => {
    const random = createRandom(seed);
    return Array.from(
      { length: 20 },
      () => random.weighted({ a: 1, b: 3, never: 0 }),
    );
  };
  assertEquals(run(5), run(5));
  assertEquals(run(5).includes('never'), false);
  assertEquals(run(5).join() === run(6).join(), false);
});

Deno.test('household: a condition is reported once, after its limit', () => {
  const holds = createHolds();
  const silent = new Map([['silent', 1000]]);
  assertEquals(holds.observe(0, silent), []);
  assertEquals(holds.observe(900, silent), []);
  assertEquals(holds.observe(1000, silent), ['silent']);
  assertEquals(holds.observe(5000, silent), []);
  assertEquals(holds.observe(5100, new Map()), []);
  assertEquals(holds.observe(5200, silent), []);
  assertEquals(holds.observe(6200, silent), ['silent']);
});

Deno.test('household: a host stall does not count towards a limit', () => {
  const holds = createHolds();
  const silent = new Map([['silent', 1000]]);
  holds.observe(0, silent);
  assertEquals(holds.observe(9000, silent, 8500), []);
  assertEquals(holds.observe(9600, silent), ['silent']);
});

Deno.test('household: a gap between observations is no long condition', () => {
  const holds = createHolds();
  const silent = new Map([['silent', 60_000]]);
  holds.observe(0, silent);
  assertEquals(holds.observe(70_000, silent), []);
});

function facts(change: Partial<PlayerFacts> = {}): PlayerFacts {
  return {
    state: 'playing',
    positionMs: 10_000,
    current: { entryId: '1', code: songCode(1) },
    speakers: ['a'],
    ...change,
  };
}
function conditions(
  now: PlayerFacts,
  heard: { code: number; second: number; atMs: number } | null,
  change: Partial<Parameters<typeof playerConditions>[0]> = {},
) {
  return [
    ...playerConditions({
      atMs: 100_000,
      intent: 'play',
      settledMs: 60_000,
      before: facts({ positionMs: 9_000 }),
      now,
      speakers: new Map([['a', { healthy: true, heard }]]),
      crossfading: false,
      ...change,
    }).keys(),
  ];
}
const good = { code: songCode(1), second: 12, atMs: 99_800 };

Deno.test('household: a speaker must hear the current song and second', () => {
  assertEquals(conditions(facts(), good), []);
  assertEquals(conditions(facts(), { ...good, code: songCode(2) }), [
    'wrong-song:a',
  ]);
  assertEquals(conditions(facts(), { ...good, second: 60 }), [
    'wrong-position:a',
  ]);
  assertEquals(conditions(facts(), { ...good, atMs: 90_000 }), ['silent:a']);
  assertEquals(conditions(facts(), null), ['silent:a']);
});

Deno.test('household: playback must continue, unless nobody can hear it', () => {
  assertEquals(conditions(facts({ positionMs: 9_000 }), good), [
    'position-stuck',
  ]);
  assertEquals(conditions(facts({ state: 'stopped' }), good), ['not-playing']);
  assertEquals(
    conditions(facts({ state: 'paused' }), null, { intent: 'quiet' }),
    [],
  );
  assertEquals(
    conditions(facts(), null, {
      speakers: new Map([['a', { healthy: false, heard: null }]]),
    }),
    [],
  );
});

const saved: Saved = {
  id: '1',
  entries: ['1', '2', '3'],
  current: '2',
  positionMs: 20_000,
  repeat: 'off',
  isShuffleEnabled: false,
  isConsumeEnabled: false,
  crossfadeMs: 0,
  volume: 40,
  speakers: ['a'],
};

Deno.test('household: a restart may play on, but not lose anything', () => {
  const losses = (change: Partial<Saved>) =>
    restartLosses([saved], [{ ...saved, ...change }], 9_000, 3_000);
  assertEquals(losses({}), []);
  assertEquals(losses({ positionMs: 18_000 }), []);
  assertEquals(losses({ current: '3', positionMs: 0 }), []);
  assertEquals(losses({ positionMs: 2_000 }), [
    'player 1 position: 20000 -> 2000',
  ]);
  assertEquals(
    restartLosses([{ ...saved, positionMs: null }], [saved], 9_000, 3_000),
    [],
  );
  assertEquals(losses({ current: '1' }), ['player 1 current: "2" -> "1"']);
  assertEquals(losses({ entries: ['1', '2'] }), [
    'player 1 entries: ["1","2","3"] -> ["1","2"]',
  ]);
  assertEquals(losses({ volume: 50 }), ['player 1 volume: 40 -> 50']);
  assertEquals(restartLosses([saved], [], 0, 0), ['player 1 is gone']);
});

Deno.test('household: restart comparisons keep mixed media and duplicate episode occurrences', () => {
  const snapshot = savedEntries([
    { entryId: '1', reference: { kind: 'song', id: 'song' } },
    { entryId: '2', reference: { kind: 'episode', id: 'episode' } },
    { entryId: '3', reference: { kind: 'episode', id: 'episode' } },
  ]);
  assertEquals(snapshot.entries, ['1', '2', '3']);
  const before = { ...saved, ...snapshot };
  assertEquals(
    restartLosses([before], [structuredClone(before)], 1000, 3000),
    [],
  );
  const changed = structuredClone(before);
  changed.references[1].reference = { kind: 'episode', id: 'different' };
  assertEquals(restartLosses([before], [changed], 1000, 3000), [
    'player 1 reference changed for entry 2',
  ]);
  const consumed = {
    ...before,
    isConsumeEnabled: true,
    entries: ['1', '3'],
    current: '3',
    positionMs: 0,
    references: [snapshot.references[0], snapshot.references[2]],
  };
  assertEquals(
    restartLosses(
      [{ ...before, isConsumeEnabled: true }],
      [consumed],
      1000,
      3000,
    ),
    [],
  );
  assertEquals(
    restartLosses([before], [{ ...before, references: undefined }], 1000, 3000),
    ['player 1 queue references missing after restart'],
  );
});

Deno.test('household: growth ignores one odd sample', () => {
  const at = (hour: number, value: number) => ({
    atMs: hour * 3_600_000,
    value,
  });
  assertEquals(growthPerHour([at(0, 10), at(1, 20), at(2, 30)]), 10);
  assertEquals(
    growthPerHour([at(0, 5), at(1, 5), at(2, 900), at(3, 5), at(4, 5)]),
    0,
  );
  assertEquals(growthPerHour([at(0, 5)]), 0);
});

Deno.test('household: consume keeps history and only removes a leading run from current', () => {
  const old = { ...saved, isConsumeEnabled: true };
  assertEquals(
    consumedEntriesSurvive({ ...old, entries: [], current: null }, {
      ...old,
      entries: [],
      current: null,
    }),
    true,
  );
  const now = (entries: string[], current: string | null = '2') => ({
    ...old,
    entries,
    current,
  });
  assertEquals(consumedEntriesSurvive(old, now(['1', '3'], '3')), true);
  assertEquals(consumedEntriesSurvive(old, now(['2', '3'])), false);
  assertEquals(consumedEntriesSurvive(old, now(['3'], '3')), false);
  for (
    const changed of [now([]), now(['2']), now(['3', '2']), now(['2', '4'])]
  ) {
    assertEquals(
      restartLosses([old], [changed], 9000, 3000).some((s) =>
        s.includes('consumed entries')
      ),
      true,
    );
  }
  const shuffled = { ...old, isShuffleEnabled: true };
  assertEquals(consumedEntriesSurvive(shuffled, now(['1', '3'], '3')), null);
  assertEquals(consumedEntriesSurvive(shuffled, now(['3', '1'], '3')), false);
  assertEquals(consumedEntriesSurvive(shuffled, now(['1'], '2')), false);
  assertEquals(consumedEntriesSurvive(shuffled, now([], null)), false);
});

Deno.test('household: traversal keeps entries, repeat/shuffle ambiguity is counted', () => {
  const old = { ...saved, isConsumeEnabled: true };
  for (const current of ['1', '2', '3']) {
    assertEquals(consumedEntriesSurvive(old, { ...old, current }), true);
  }
  const counts = { comparisons: 0, skipped: 0 };
  const ambiguous = { ...old, isShuffleEnabled: true, repeat: 'all' };
  assertEquals(
    restartLosses(
      [ambiguous],
      [{
        ...ambiguous,
        entries: ['3', '1', '2'],
        current: '3',
      }],
      9000,
      3000,
      counts,
    ),
    [],
  );
  assertEquals(counts, { comparisons: 0, skipped: 1 });
});

Deno.test('household: consume exhaustion without a surviving current is a counted skip', () => {
  const old = { ...saved, isConsumeEnabled: true };
  const counts = { comparisons: 0, skipped: 0 };
  assertEquals(
    restartLosses(
      [old],
      [{
        ...old,
        entries: ['1'],
        current: null,
        positionMs: 0,
      }],
      9000,
      3000,
      counts,
    ),
    [],
  );
  assertEquals(counts, { comparisons: 0, skipped: 1 });
});

Deno.test('household: growth uses at least three samples of one actual server process', () => {
  const sample = (run: number, pid: number, hour: number, rssKiB: number) => ({
    run,
    pid,
    atMs: hour * 3600000,
    rssKiB,
  });
  const rows = [
    sample(1, 10, 0, 100),
    sample(1, 10, 1, 110),
    sample(1, 10, 2, 120),
    sample(2, 20, 3, 50),
    sample(2, 20, 4, 50),
    sample(3, 30, 5, 100),
    sample(3, 31, 6, 100),
    sample(3, 31, 7, 100),
  ];
  assertEquals(processGrowth(rows), [
    { run: 1, pid: 10, samples: 3, growthPerHour: { rssKiB: 10 } },
    { run: 2, pid: 20, samples: 2, growthPerHour: 'not measured' },
    { run: 3, pid: 30, samples: 3, growthPerHour: 'not measured' },
  ]);
  assertEquals(processGrowth([]), []);
  assertEquals(
    processGrowth([rows[0], rows[0], rows[0]])[0].growthPerHour,
    'not measured',
  );
});
Deno.test('household: only a healthy host can accuse the server', () => {
  const sample = { serverSilentMs: 30_000, controlSilentMs: 10, lateMs: 5 };
  assertEquals(judgeProbe(sample, 20_000), 'frozen');
  assertEquals(judgeProbe({ ...sample, serverSilentMs: 300 }, 20_000), 'ok');
  assertEquals(
    judgeProbe({ ...sample, controlSilentMs: 30_000 }, 20_000),
    'host-stall',
  );
  assertEquals(judgeProbe({ ...sample, lateMs: 9_000 }, 20_000), 'host-stall');
});

Deno.test('household: a disk explains only a stall it shared', () => {
  assertEquals(diskExplains(27_149, 27_978), true);
  assertEquals(diskExplains(27_149, 228), false);
  assertEquals(diskExplains(1_500, 1_500), false);
});
