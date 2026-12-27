// Saved queue entries whose song the catalog does not know yet. The first scan
// of a process can still find it, so until then the player keeps the entry
// without showing it, and saves it in its place.
import type { QueueSnapshot } from './queue-source.ts';

type SavedEntry = QueueSnapshot['items'][number];

export interface WithheldQueue {
  entries: readonly SavedEntry[];
  /** The whole saved queue, as entry ids. */
  order: readonly number[];
  /** The same as it was before shuffle. */
  originalOrder: readonly number[];
  /** Where playback was, when that entry is itself withheld. */
  place?: { entryId: number; positionMs: number };
}

/** The unknown entries out of a saved queue. */
export function withholdEntries(
  saved: readonly SavedEntry[],
  unknown: ReadonlySet<number>,
  place?: WithheldQueue['place'],
): WithheldQueue {
  const last = saved.length;
  return {
    entries: saved.filter(({ id }) => unknown.has(id)),
    order: saved.map(({ id }) => id),
    originalOrder: [...saved]
      .sort((a, b) => (a.originalPos ?? last) - (b.originalPos ?? last))
      .map(({ id }) => id),
    ...(place && unknown.has(place.entryId) ? { place } : {}),
  };
}

/** Put each held entry behind the one it followed in the saved order, or behind
 * the nearest earlier one which is still queued. The rest keeps its order. */
export function placeWithheld<T extends { id: number }>(
  items: readonly T[],
  held: readonly T[],
  order: readonly number[],
): T[] {
  const present = new Set(items.map(({ id }) => id));
  const waiting = new Map(held.map((entry) => [entry.id, entry]));
  const first: T[] = [];
  const behind = new Map<number, T[]>();
  let group = first;
  for (const id of order) {
    if (present.has(id)) behind.set(id, group = []);
    else if (waiting.has(id)) group.push(waiting.get(id)!);
  }
  return [
    ...first,
    ...items.flatMap((entry) => [entry, ...behind.get(entry.id) ?? []]),
  ];
}

/** The queue order and the order before shuffle, with the held entries back. */
export function withWithheld<T extends { id: number }>(
  queue: {
    items: readonly T[];
    originalPos: ReadonlyMap<number, number>;
  },
  held: readonly T[],
  { order, originalOrder, entries }: WithheldQueue,
): { items: T[]; originalPos: Map<number, number> } {
  const { items, originalPos } = queue;
  const last = Number.MAX_SAFE_INTEGER;
  const unshuffled = originalPos.size ||
      entries.some((entry) => entry.originalPos !== undefined)
    ? placeWithheld(
      items.toSorted((a, b) =>
        (originalPos.get(a.id) ?? last) - (originalPos.get(b.id) ?? last)
      ),
      held,
      originalOrder,
    )
    : [];
  return {
    // The saved round can differ from the original order even with shuffle off.
    // Only an actual shuffle transition changes this order.
    items: placeWithheld(items, held, order),
    originalPos: new Map(unshuffled.map(({ id }, position) => [id, position])),
  };
}
