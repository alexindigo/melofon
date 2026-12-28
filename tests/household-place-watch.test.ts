import { assertEquals } from '@std/assert';
import {
  createPlaceWatch,
  type PlaceReading,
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
