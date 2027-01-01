import { assertEquals } from '@std/assert';
import {
  createPlaceWatch,
  heardToEnd,
  type PlaceReading,
  placeSetupFault,
} from './household/place-watch.ts';

function reading(a = 5000, b = 0, state = 'playing'): PlaceReading {
  return {
    places: {
      admin: { e: { positionMs: a, isPlayed: false } },
      friend: { e: { positionMs: b, isPlayed: false } },
    },
    players: [{ id: '1', episode: 'e', positionMs: 8000, state }],
  };
}
Deno.test('place watch: the other person write alarms independently of direction', () => {
  const w = createPlaceWatch();
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(reading());
  assertEquals(w.read(reading(1000, 8000)).map((f) => f.rule), [
    'nobody',
  ]);
});
Deno.test('place watch: an explicit seek does not authorize the other person', () => {
  const w = createPlaceWatch();
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(reading());
  w.action({ person: 'admin', player: '1', kind: 'reset' });
  assertEquals(w.read(reading(1000, 7000)).map((f) => f.rule), ['nobody']);
});
Deno.test('place watch: acknowledged pause is saved and then remains stable', () => {
  const w = createPlaceWatch();
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(reading());
  w.action({ person: 'friend', player: '1', kind: 'pause' });
  assertEquals(w.read(reading(5000, 0, 'paused'), true), []);
  assertEquals(w.read(reading(5000, 0, 'paused')).map((f) => f.rule), [
    'pause',
  ]);
  assertEquals(w.read(reading(8000, 0, 'paused')).map((f) => f.rule), [
    'pause',
  ]);
  assertEquals(w.read(reading(8000, 0, 'paused')), []);
});
Deno.test('place watch: restart accepts playing advance and at most 15 seconds loss on kill', () => {
  const w = createPlaceWatch();
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(reading(20000));
  w.restarting('SIGKILL');
  assertEquals(w.read(reading(6000)).filter((f) => f.rule === 'restart'), []);
  w.restarting('SIGTERM');
  assertEquals(w.read(reading(5000)).map((f) => f.rule), ['restart']);
  w.restarting('SIGTERM');
  assertEquals(w.read(reading(7000)), []);
});
Deno.test('place watch: ambiguous intervals count skips; browser play grants only its person', () => {
  const w = createPlaceWatch();
  w.read(reading());
  assertEquals(w.read(reading(1000, 2000), true), []);
  assertEquals(w.counts.nobody.skipped, 2);
  assertEquals(w.read(reading()).length, 0);
  w.action({ person: 'friend', episode: 'e', kind: 'browser' });
  assertEquals(w.read(reading(5000, 3000)), []);
});

Deno.test('place watch: withdrawn backwards rule is explicit, not a silent pass', () => {
  const w = createPlaceWatch();
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(reading());
  assertEquals(w.read(reading(0)), []);
  assertEquals('backwards' in w.counts, false);
  assertEquals(w.disabled.backwards.includes('two false alarms'), true);
});

Deno.test('place watch: two paused players sharing one private place are ambiguous', () => {
  for (const shared of [true, false]) {
    const w = createPlaceWatch();
    const people = ['admin', shared ? 'admin' : 'friend'];
    for (const [i, person] of people.entries()) {
      w.action({ person, player: String(i + 1), kind: 'start' });
    }
    const before = reading();
    before.players.push({ ...before.players[0], id: '2', positionMs: 9000 });
    w.read(before);
    for (const [i, person] of people.entries()) {
      w.action({ person, player: String(i + 1), kind: 'pause' });
    }
    const after = reading(shared ? 11265 : 10825, shared ? 0 : 11265, 'paused');
    after.players[0].positionMs = 10825;
    after.players.push({ ...after.players[0], id: '2', positionMs: 11265 });
    assertEquals(w.read(after), []);
    assertEquals(w.counts.pause.comparisons, shared ? 0 : 2);
    assertEquals(w.counts.pause.skipped, shared ? 2 : 0);
  }
});

Deno.test('place watch: an old episode is not authorized forever; one late departure save is', () => {
  const w = createPlaceWatch();
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(reading());
  const left = reading();
  left.players[0].episode = null;
  assertEquals(w.read(left), []);
  assertEquals(w.read({ ...left, places: reading(8100).places }), []);
  assertEquals(
    w.read({ ...left, places: reading(8200).places }).map((f) => f.rule),
    ['nobody'],
  );
});

Deno.test('place watch: direct touches survive ambiguous reads and expire after a clean comparison', () => {
  const w = createPlaceWatch(), idle = reading(0);
  idle.players = [];
  w.read(idle);
  w.action({ person: 'friend', episode: 'e', kind: 'reset' });
  const changed = { ...idle, places: reading(0, 1000).places };
  assertEquals(w.read(changed, true), []);
  assertEquals(w.read(changed), []);
  assertEquals(
    w.read({ ...idle, places: reading(0, 2000).places }).map((f) => f.rule),
    ['nobody'],
  );
});

Deno.test('place watch: unknown ownership skips restart and pause, including outgoing players', () => {
  const w = createPlaceWatch();
  w.read(reading());
  w.restarting('SIGTERM');
  assertEquals(w.read(reading(6000)), []);
  assertEquals(w.counts.restart.skipped, 2);
});
Deno.test('place watch: unknown outgoing ownership skips pause comparisons', () => {
  const p = createPlaceWatch(), paused = reading(8000, 0, 'paused');
  p.action({ person: 'admin', player: '1', kind: 'start' });
  p.read(paused);
  paused.players.push({
    ...paused.players[0],
    id: 'unknown',
    state: 'playing',
  });
  p.read(paused);
  const after = structuredClone(paused);
  after.players.pop();
  after.places.admin.e.positionMs = 9000;
  const skipped = p.counts.pause.skipped;
  assertEquals(p.read(after), []);
  assertEquals(p.counts.pause.skipped, skipped + 1);
});

/** Player 1 is paused in episode e; player 2 plays it until it leaves. */
function departure(person = 'admin', episode = 'e') {
  const w = createPlaceWatch();
  const at = (place: number, second: string | null): PlaceReading => ({
    places: reading(place).places,
    players: [
      { id: '1', episode: 'e', positionMs: 8000, state: 'paused' },
      { id: '2', episode: second, positionMs: 20_000, state: 'playing' },
    ],
  });
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.action({ person, player: '2', kind: 'start' });
  w.read(at(8000, episode));
  w.read(at(8000, episode));
  const rules = (place: number, second: string | null = null) =>
    w.read(at(place, second)).map((finding) => finding.rule);
  return { w, rules };
}

Deno.test('place watch: a late save after a departure is no change to the other paused player', () => {
  const { w, rules } = departure();
  w.action({ person: 'admin', player: '2', kind: 'start' });
  assertEquals(rules(8000), []);
  assertEquals(rules(21_000), []);
  assertEquals(rules(21_000), []);
  // The departure explains one interval, not whatever comes later.
  assertEquals(rules(22_000), ['pause']);
});

Deno.test('place watch: a natural departure and its save may fall into one interval', () => {
  const { rules } = departure();
  assertEquals(rules(21_000), []);
});

Deno.test('place watch: a stable paused place alarms when no departure explains its change', () => {
  // Nobody left; another episode was left; another person left this one.
  for (
    const [person, episode, next] of [
      ['admin', 'f', 'f'],
      ['admin', 'f', null],
      ['friend', 'e', null],
    ] as const
  ) {
    const { w, rules } = departure(person, episode);
    assertEquals(rules(8000, next), []);
    const compared = w.counts.pause.comparisons;
    assertEquals(rules(21_000, next), ['pause']);
    assertEquals(w.counts.pause.comparisons, compared + 1);
  }
});

Deno.test('place watch: a new pause must be saved exactly, also beside a departure', () => {
  const { w } = departure();
  w.action({ person: 'admin', player: '1', kind: 'pause' });
  const now = reading(21_000, 0, 'paused');
  now.players[0].positionMs = 9000;
  assertEquals(w.read(now).map((finding) => finding.rule), ['pause']);
});

/** An episode whose saved place is behind or ahead of what the player plays. */
function heard(
  place: { positionMs: number; isPlayed: boolean },
  positionMs: number,
  episode: string | null = 'e',
): PlaceReading {
  return {
    places: { admin: { e: place }, friend: { e: { ...finished } } },
    players: [{
      id: '1',
      episode,
      positionMs,
      durationMs: finished.positionMs,
      state: 'playing',
    }],
  };
}
const finished = { positionMs: 18_000, isPlayed: true };
/** Player 1 hears the episode to its end, and the rules which a restart breaks
 * if the place is `after` it. */
function untilTheEnd() {
  const w = createPlaceWatch();
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(heard({ positionMs: 17_000, isPlayed: false }, 17_500));
  w.read(heard(finished, 17_990));
  return {
    w,
    restarted(after: number, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') {
      w.restarting(signal);
      return w.read(heard({ positionMs: after, isPlayed: false }, after))
        .map((finding) => `${finding.rule} ${finding.person}`);
    },
  };
}

Deno.test('place watch: whoever hears a finished episode again is followed from there, and no further back', () => {
  for (
    const again of [
      'a person starts it',
      'its turn comes again',
      'it repeats at once',
    ]
  ) {
    for (
      const [after, alarms] of [
        [7000, []],
        [6999, ['restart admin']],
        [0, ['restart admin']],
      ] as const
    ) {
      const { w, restarted } = untilTheEnd();
      if (again === 'a person starts it') {
        w.action({ person: 'admin', player: '1', kind: 'start' });
      } else if (again === 'its turn comes again') {
        w.read(heard(finished, 0, null));
      }
      // The old place stays until the first save of the new hearing.
      w.read(heard(finished, 0));
      w.read(heard(finished, 7000));
      assertEquals(restarted(after), [...alarms], `${again}, ${after}`);
    }
  }
});

Deno.test('place watch: whoever seeks back is followed from there, and no further back', () => {
  for (
    const [after, alarms] of [[2000, []], [500, ['restart admin']]] as const
  ) {
    const w = createPlaceWatch(), far = { positionMs: 9000, isPlayed: false };
    w.action({ person: 'admin', player: '1', kind: 'start' });
    w.read(heard(far, 9500));
    w.action({ person: 'admin', player: '1', kind: 'reset' });
    w.read(heard(far, 1000));
    w.read(heard(far, 2000));
    w.restarting('SIGTERM');
    assertEquals(
      w.read(heard({ positionMs: after, isPlayed: false }, after)).map((f) =>
        `${f.rule} ${f.person}`
      ),
      [...alarms],
    );
  }
});

Deno.test('place watch: a player which jumps back by itself excuses no lost place', () => {
  // The second one counts as played already, but was not heard to its end.
  for (
    const far of [
      { positionMs: 9000, isPlayed: false },
      { positionMs: 17_100, isPlayed: true },
    ]
  ) {
    const w = createPlaceWatch();
    w.action({ person: 'admin', player: '1', kind: 'start' });
    w.read(heard(far, far.positionMs));
    w.read(heard(far, far.positionMs + 100));
    w.read(heard(far, 1000));
    w.restarting('SIGTERM');
    assertEquals(
      w.read(heard({ positionMs: 1000, isPlayed: false }, 1000)).map((f) =>
        f.rule
      ),
      ['restart'],
    );
  }
});

Deno.test('place watch: the end of an episode may be saved a millisecond early', () => {
  const played = (positionMs: number) => ({ positionMs, isPlayed: true });
  assertEquals(heardToEnd(played(30_000), 30_000), true);
  assertEquals(heardToEnd(played(29_999), 30_000), true);
  assertEquals(heardToEnd(played(29_101), 30_000), false);
  assertEquals(
    heardToEnd({ ...played(30_000), isPlayed: false }, 30_000),
    false,
  );
  assertEquals(heardToEnd(played(30_000), undefined), false);
});

Deno.test('place watch: once the new hearing is saved, that place counts', () => {
  const { w, restarted } = untilTheEnd();
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(heard(finished, 0));
  w.read(heard({ positionMs: 10_000, isPlayed: false }, 10_000));
  // The player is read behind its saved place, as after a restart.
  w.read(heard({ positionMs: 10_000, isPlayed: false }, 9000));
  assertEquals(restarted(9500), ['restart admin']);
});

Deno.test('place watch: a setup which could watch nothing is refused', () => {
  const refused = (...args: string[]) => placeSetupFault(args) !== undefined;
  assertEquals(refused('--minutes=30', '--podcasts'), false);
  assertEquals(refused('--qualify'), false);
  assertEquals(refused('--place', '--podcasts'), false);
  assertEquals(refused('--place', '--podcasts', '--place-fault=old'), false);
  assertEquals(refused('--place'), true);
  assertEquals(refused('--place', '--podcasts', '--qualify'), true);
  assertEquals(refused('--podcasts', '--place-fault=old'), true);
  assertEquals(refused('--place', '--podcasts', '--place-fault=odl'), true);
  assertEquals(refused('--place', '--podcasts', '--place-fault'), true);
  assertEquals(refused('--places', '--podcasts'), true);
});

Deno.test('place watch: a watch knows whether it compared anything at all', () => {
  const w = createPlaceWatch();
  assertEquals(w.compared(), 0);
  w.action({ person: 'admin', player: '1', kind: 'start' });
  w.read(reading());
  w.read(reading(), true);
  assertEquals(w.compared(), 0);
  w.read(reading());
  assertEquals(w.compared() > 0, true);
});

Deno.test('place watch: a change which nobody made is only reported once the departure and its late save are over', () => {
  // The change comes before the first, second or third reading after Next.
  for (const [readings, reported] of [[0, false], [1, false], [2, true]]) {
    const w = createPlaceWatch();
    w.action({ person: 'admin', player: '1', kind: 'start' });
    w.read(reading());
    w.read(reading());
    assertEquals(w.wouldReport('admin', 'e'), false, 'it plays there');
    w.action({ person: 'admin', player: '1', kind: 'start' });
    const left = reading();
    left.players[0].episode = null;
    for (let n = 0; n < Number(readings); n++) {
      w.read(left, true);
      assertEquals(w.read(left), []);
    }
    assertEquals(w.wouldReport('admin', 'e'), reported);
    const changed = { ...left, places: reading(0).places };
    assertEquals(
      w.read(changed).map((finding) => finding.rule),
      reported ? ['nobody'] : [],
    );
  }
});
