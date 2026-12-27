// A playlist keeps entries whose song the catalog does not know at the moment.
// Nobody sees them, so nobody can have meant them when editing the rest.
import { placeWithheld } from './withheld-queue.ts';

export interface StoredEntry {
  trackId: string;
  visible: boolean;
}

/** The stored list after its visible songs were replaced by `next`: a hidden
 * entry stays behind the entry it followed, unless `next` names it itself.
 * Emptying a list which showed something empties all of it. */
export function replaceVisibleTracks(
  stored: readonly StoredEntry[],
  next: readonly string[],
): string[] {
  if (!next.length && stored.some(({ visible }) => visible)) return [];
  // The same song can be listed twice, so entries are told apart by their place.
  const places = new Map<string, number[]>();
  for (const [place, { trackId }] of stored.entries()) {
    places.set(trackId, [...places.get(trackId) ?? [], place]);
  }
  let added = stored.length;
  const items = next.map((trackId) => ({
    id: places.get(trackId)?.shift() ?? added++,
    trackId,
  }));
  const named = new Set(items.map(({ id }) => id));
  const hidden = stored.flatMap(({ trackId, visible }, id) =>
    visible || named.has(id) ? [] : [{ id, trackId }]
  );
  return placeWithheld(items, hidden, [...stored.keys()])
    .map(({ trackId }) => trackId);
}
