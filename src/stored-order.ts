// Stored lists keep entries whose song the catalog does not know at the moment.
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
  return replaceVisibleEntries(stored, next).map(({ trackId }) => trackId);
}

/** Ordinals identify occurrences even when a song is listed more than once.
 * New occurrences use ordinals beyond the old list. */
export function replaceVisibleEntries(
  stored: readonly StoredEntry[],
  next: readonly string[],
): { id: number; trackId: string }[] {
  if (!next.length && stored.some(({ visible }) => visible)) return [];
  // The same song can be listed twice, so entries are told apart by their place.
  const places = new Map<string, { ids: number[]; next: number }>();
  for (const [place, { trackId }] of stored.entries()) {
    const occurrences = places.get(trackId) ?? { ids: [], next: 0 };
    occurrences.ids.push(place);
    places.set(trackId, occurrences);
  }
  let added = stored.length;
  const items = next.map((trackId) => {
    const occurrences = places.get(trackId);
    const id = occurrences?.ids[occurrences.next++];
    return { id: id ?? added++, trackId };
  });
  const named = new Set(items.map(({ id }) => id));
  const hidden = stored.flatMap(({ trackId, visible }, id) =>
    visible || named.has(id) ? [] : [{ id, trackId }]
  );
  return placeWithheld(items, hidden, [...stored.keys()]);
}
