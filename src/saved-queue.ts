// The saved client queue's visible projection and occurrence-aware edits.
import { replaceVisibleEntries, type StoredEntry } from './stored-order.ts';

export interface QueuePlace {
  currentIndex: number;
  positionMs: number;
}

/** The next available occurrence is the fallback for a withheld current song. */
export function visibleQueuePlace(
  entries: readonly StoredEntry[],
  place: QueuePlace,
): QueuePlace | null {
  const visible = entries.flatMap(({ visible }, index) =>
    visible ? [index] : []
  );
  if (!visible.length) return null;
  const next = visible.findIndex((index) => index >= place.currentIndex);
  const currentIndex = next === -1 ? visible.length - 1 : next;
  return {
    currentIndex,
    positionMs: visible[currentIndex] === place.currentIndex
      ? place.positionMs
      : 0,
  };
}

/** A read-save cycle keeps a withheld place, until the client uses its fallback.
 * Replacing every previously visible song starts a new queue. */
export function replaceSavedQueue(
  stored: readonly StoredEntry[],
  place: QueuePlace,
  next: { trackIds: readonly string[] } & QueuePlace,
): { trackIds: string[] } & QueuePlace {
  const previous = visibleQueuePlace(stored, place);
  const visibleIds = new Set(
    stored.filter(({ visible }) => visible).map(({ trackId }) => trackId),
  );
  const unrelated = next.trackIds.length > 0 &&
    !next.trackIds.some((id) => visibleIds.has(id));
  const entries = replaceVisibleEntries(unrelated ? [] : stored, next.trackIds);
  // With every stored entry marked visible, the same owner matches ordinals
  // without inserting anything: the client's selected index stays meaningful.
  const nextPlace = replaceVisibleEntries(
    (unrelated ? [] : stored).map((entry) => ({ ...entry, visible: true })),
    next.trackIds,
  )[next.currentIndex]?.id;
  const oldVisible = stored.flatMap(({ visible }, id) => visible ? [id] : []);
  const projectedEntries = entries.map(({ id, trackId }) => ({
    id,
    trackId,
    visible: stored[id]?.visible !== false,
  }));
  const projected = visibleQueuePlace(projectedEntries, {
    currentIndex: entries.findIndex(({ id }) => id === place.currentIndex),
    positionMs: place.positionMs,
  });
  const projectedId = projected === null
    ? undefined
    : projectedEntries.filter(({ visible }) => visible)[projected.currentIndex]
      ?.id;
  const keepPlace = !unrelated &&
    stored[place.currentIndex]?.visible === false &&
    (previous === null && next.trackIds.length === 0 ||
      previous !== null && nextPlace === oldVisible[previous.currentIndex] &&
        next.positionMs === previous.positionMs && projectedId === nextPlace);
  const currentId = keepPlace ? place.currentIndex : nextPlace;
  const currentIndex = entries.findIndex(({ id }) => id === currentId);
  return {
    trackIds: entries.map(({ trackId }) => trackId),
    currentIndex: Math.max(0, currentIndex),
    positionMs: keepPlace ? place.positionMs : next.positionMs,
  };
}
