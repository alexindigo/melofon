import { assertEquals } from '@std/assert';
import { createSongWaits, systemWaitClock } from '../src/song-wait.ts';
import { handClock } from './helpers/wait-clock.ts';

function setup() {
  const time = handClock(), told: unknown[] = [];
  const waits = createSongWaits({
    clock: time.clock,
    waiting: (facts) => told.push(facts),
    over: (facts) => told.push(facts),
  });
  const source = () => {
    const controller = new AbortController();
    return { signal: controller.signal, stop: () => controller.abort() };
  };
  return { ...time, waits, told, source };
}
type Setup = ReturnType<typeof setup>;
type Source = ReturnType<Setup['source']>;

for (const waitingFor of ['open', 'read', 'first_sound'] as const) {
  Deno.test(`a song which waits for "${waitingFor}" is told once, and once that it started`, () => {
    const { waits, told, source, pass, running } = setup();
    const song = source();
    waits.expect(song, 'song-1');
    if (waitingFor !== 'open') waits.needs(song, waitingFor);
    pass(4999);
    assertEquals(told, []);
    pass(1);
    const line = { song: 'song-1', waitingFor, waitMs: 5000 };
    assertEquals(told, [line]);
    waits.needs(song, 'first_sound');
    pass(60_000);
    assertEquals(told, [line], 'no repetition while it hangs');
    waits.started(song);
    waits.started(song);
    waits.failed(song);
    assertEquals(told, [
      line,
      { song: 'song-1', outcome: 'started', waitMs: 65_000 },
    ]);
    assertEquals(running(), 0);
  });
}

Deno.test('a song which fails after it was told ends with one line', () => {
  const { waits, told, source, pass } = setup();
  const song = source();
  waits.expect(song, 'song-1');
  pass(7000);
  waits.failed(song);
  song.stop();
  assertEquals(told, [
    { song: 'song-1', waitingFor: 'open', waitMs: 7000 },
    { song: 'song-1', outcome: 'failed', waitMs: 7000 },
  ]);
});

const ways: Record<string, (waits: Setup['waits'], song: Source) => void> = {
  'its first sound': (waits, song) => waits.started(song),
  'its failure': (waits, song) => waits.failed(song),
  'a stop, a skip or a queue edit': (_waits, song) => song.stop(),
  'the end of the reader': (waits) => waits.close(),
};
for (const [name, leave] of Object.entries(ways)) {
  Deno.test(`${name} in time clears the timer and tells nothing`, () => {
    const { waits, told, source, pass, running } = setup();
    const song = source();
    waits.expect(song, 'song-1');
    assertEquals(running(), 1);
    pass(4999);
    leave(waits, song);
    assertEquals(running(), 0);
    pass(60_000);
    waits.started(song);
    assertEquals(told, []);
  });
}

for (
  const name of ['a stop, a skip or a queue edit', 'the end of the reader']
) {
  Deno.test(`${name} after the line adds no other`, () => {
    const { waits, told, source, pass } = setup();
    const song = source();
    waits.expect(song, 'song-1');
    pass(5000);
    assertEquals(told.length, 1);
    ways[name](waits, song);
    waits.started(song);
    waits.failed(song);
    assertEquals(told.length, 1);
  });
}

Deno.test('the next song is waited for only once the song before it is over', () => {
  const { waits, told, source, pass, running } = setup();
  const first = source(), second = source();
  waits.expect(first, 'song-1');
  waits.started(first);
  waits.expect(second, 'song-2', first);
  pass(200_000);
  assertEquals([told, running()], [[], 0], 'the first one still plays');
  waits.ended(first);
  pass(5000);
  assertEquals(told, [
    { song: 'song-2', waitingFor: 'open', waitMs: 5000 },
  ]);
});

Deno.test('silence which fills up a song belongs to it', () => {
  const { waits, told, source, pass } = setup();
  const first = source(), second = source();
  waits.expect(second, 'song-2', first);
  waits.ended(first, 8000);
  pass(12_999);
  assertEquals(told, []);
  pass(1);
  assertEquals(told, [
    { song: 'song-2', waitingFor: 'open', waitMs: 5000 },
  ]);
});

Deno.test('a song chosen after the end is given its own time', () => {
  const { waits, told, source, pass } = setup();
  const first = source(), withdrawn = source(), chosen = source();
  waits.expect(withdrawn, 'song-2', first);
  waits.ended(first);
  pass(4000);
  withdrawn.stop();
  waits.expect(chosen, 'song-3', first);
  pass(4999);
  assertEquals(told, []);
  pass(1);
  assertEquals(told, [
    { song: 'song-3', waitingFor: 'open', waitMs: 5000 },
  ]);
});

Deno.test('a song already mixed into the end of the one before is not waited for', () => {
  const { waits, told, source, pass, running } = setup();
  const first = source(), second = source();
  waits.expect(second, 'song-2', first);
  waits.started(second);
  waits.ended(first);
  assertEquals(running(), 0);
  pass(60_000);
  assertEquals(told, []);
});

Deno.test('a lost output ends every wait with its own line', () => {
  const { waits, told, source, pass, running } = setup();
  const first = source(), second = source();
  waits.expect(first, 'song-1');
  waits.expect(second, 'song-2', first);
  pass(5000);
  waits.outputFailed();
  assertEquals(told.slice(1), [
    { song: 'song-1', outcome: 'failed', waitMs: 5000 },
  ]);
  assertEquals(running(), 0);
});

Deno.test('nothing is expected of a withdrawn song or a closed reader', () => {
  const { waits, source, running } = setup();
  const withdrawn = source();
  withdrawn.stop();
  waits.expect(withdrawn, 'song-1');
  assertEquals(running(), 0);
  waits.close();
  waits.expect(source(), 'song-2');
  assertEquals(running(), 0);
});

Deno.test('the clock of the system calls back once, unless canceled', async () => {
  const from = systemWaitClock.now(), calls: string[] = [];
  const canceled = systemWaitClock.set(() => calls.push('canceled'), 0);
  canceled.cancel();
  await new Promise<void>((resolve) =>
    systemWaitClock.set(() => {
      calls.push('called');
      resolve();
    }, 1)
  );
  assertEquals(calls, ['called']);
  assertEquals(systemWaitClock.now() >= from, true);
});
