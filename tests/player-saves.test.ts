import { assertEquals } from '@std/assert';
import {
  changesName,
  foldPlayerSaves,
  settlePlayerSaves,
  type WaitingPlayerSave,
} from '../src/player-saves.ts';
import { stopped } from './helpers/queue.ts';
import { randomFrom } from './helpers/random-library.ts';

const place = (positionMs: number) =>
  Promise.resolve({ ...stopped, positionMs });

Deno.test('fold: of each player the last of each fact counts, and nothing is changed', async () => {
  const queue = { items: [], nextId: 1, version: 1 };
  const earlier: WaitingPlayerSave[] = [
    { playerId: 2, volume: 10, crossfadeMs: 3000 },
    { playerId: 1, queue, state: place(100), commandedAtMs: 5 },
  ];
  const later: WaitingPlayerSave[] = [
    { playerId: 1, state: place(200) },
    { playerId: 2, volume: 0 },
    { playerId: 3, crossfadeMs: 0 },
  ];
  const before = [structuredClone(earlier[0]), { ...earlier[1] }];
  const folded = foldPlayerSaves(earlier, later);
  assertEquals(await settlePlayerSaves(folded), [
    { playerId: 2, volume: 0, crossfadeMs: 3000 },
    {
      playerId: 1,
      queue,
      commandedAtMs: 5,
      state: { ...stopped, positionMs: 200 },
    },
    { playerId: 3, crossfadeMs: 0 },
  ]);
  assertEquals(earlier, before);
  assertEquals(foldPlayerSaves([], []), []);
});

Deno.test('fold: a save with a new name is told from others', () => {
  const volume: WaitingPlayerSave = { playerId: 1, volume: 0 };
  assertEquals(changesName([]), false);
  assertEquals(changesName([volume, { playerId: 2, crossfadeMs: 0 }]), false);
  assertEquals(changesName([volume, { playerId: 2, name: 'Attic' }]), true);
});

Deno.test('fold: only the place which counts is waited for', async () => {
  const folded = foldPlayerSaves(
    [{ playerId: 1, state: new Promise(() => {}) }],
    [{ playerId: 1, state: place(7) }],
  );
  assertEquals((await settlePlayerSaves(folded))[0].state?.positionMs, 7);
});

Deno.test('fold: storing once what was folded in any grouping equals storing one after the other', () => {
  type Row = WaitingPlayerSave;
  const store = (rows: Record<number, Row>, saves: readonly Row[]) => {
    for (const row of saves) {
      rows[row.playerId] = { ...rows[row.playerId], ...row };
    }
    return rows;
  };
  for (let seed = 0; seed < 300; seed++) {
    const random = randomFrom(seed);
    const saves = Array.from(
      { length: 1 + random() * 12 },
      (_, n): Row[] =>
        Array.from({ length: random() * 3 }, () => {
          const row: Row = { playerId: 1 + Math.floor(random() * 3) };
          if (random() < .4) row.volume = n;
          if (random() < .4) row.commandedAtMs = n;
          if (random() < .3) row.crossfadeMs = n;
          if (random() < .3) row.queue = { items: [], nextId: 1, version: n };
          return row;
        }),
    );
    const cut = Math.floor(random() * saves.length);
    const fold = (some: Row[][]) =>
      some.reduce((all, rows) => foldPlayerSaves(all, rows), []);
    const single = saves.reduce(store, {});
    assertEquals(store({}, fold(saves)), single, `seed ${seed}`);
    assertEquals(
      store(store({}, fold(saves.slice(0, cut))), fold(saves.slice(cut))),
      single,
      `seed ${seed}, cut ${cut}`,
    );
  }
});
