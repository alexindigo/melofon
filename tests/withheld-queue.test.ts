import { assertEquals } from '@std/assert';
import {
  placeWithheld,
  withholdEntries,
  withWithheld,
} from '../src/withheld-queue.ts';

const rows = (...ids: number[]) => ids.map((id) => ({ id }));
const ids = (entries: { id: number }[]) => entries.map(({ id }) => id);
const saved = (id: number, originalPos?: number) => ({
  id,
  reference: { kind: 'song' as const, id: `song-${id}` },
  ...(originalPos === undefined ? {} : { originalPos }),
});

Deno.test('a held entry goes back behind the nearest earlier entry still queued', () => {
  const back = (items: number[], held: number[]) =>
    ids(placeWithheld(rows(...items), rows(...held), [1, 2, 3, 4, 5]));
  assertEquals(back([1, 3, 5], [2, 4]), [1, 2, 3, 4, 5]);
  assertEquals(back([3, 4, 5], [1, 2]), [1, 2, 3, 4, 5]);
  assertEquals(back([1, 5], [4, 3, 2]), [1, 2, 3, 4, 5]);
  assertEquals(back([], [2, 4]), [2, 4]);
  // Removed, moved and added while they were away.
  assertEquals(back([1, 5], [4]), [1, 4, 5]);
  assertEquals(back([5, 3, 1], [2, 4]), [5, 3, 4, 1, 2]);
  assertEquals(back([1, 9, 3], [2]), [1, 2, 9, 3]);
  assertEquals(back([9], [2]), [2, 9]);
});

Deno.test('a shuffled queue takes held entries back in both of its orders', () => {
  // Shuffled to 3 1 4 2; 1 and 2 are not known yet.
  const queue = [saved(3, 2), saved(1, 0), saved(4, 3), saved(2, 1)];
  const withheld = withholdEntries(queue, new Set([1, 2]), {
    entryId: 3,
    positionMs: 9,
  });
  assertEquals(withheld, {
    entries: [queue[1], queue[3]],
    order: [3, 1, 4, 2],
    originalOrder: [1, 2, 3, 4],
  });
  const whole = (shuffle: boolean, items: number[], original: number[]) => {
    const result = withWithheld(
      {
        items: rows(...items),
        originalPos: new Map(original.map((id, position) => [id, position])),
        shuffle,
      },
      rows(1, 2),
      withheld,
    );
    return [ids(result.items), [...result.originalPos.keys()]];
  };
  assertEquals(whole(true, [3, 4], [3, 4]), [[3, 1, 4, 2], [1, 2, 3, 4]]);
  // Shuffle was turned off meanwhile.
  assertEquals(whole(false, [3, 4], []), [[1, 2, 3, 4], []]);
});

Deno.test('the place is kept only when its own entry is held', () => {
  const place = { entryId: 2, positionMs: 400 };
  const queue = [saved(1), saved(2)];
  assertEquals(withholdEntries(queue, new Set([2]), place).place, place);
  assertEquals(withholdEntries(queue, new Set([1]), place).place, undefined);
});
