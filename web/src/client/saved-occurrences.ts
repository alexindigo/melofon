/** Match a subsequence, optionally fixing one occurrence on either side. */
function subsequencePositions(
  shorter: readonly string[],
  longer: readonly string[],
  anchor?: { shorter: number; longer: number },
): number[] | undefined {
  const result: number[] = [];
  function range(start: number, end: number, from: number, until: number) {
    for (let index = start, at = from; index < end; index++) {
      while (at < until && shorter[index] !== longer[at]) at++;
      if (at === until) return false;
      result[index] = at++;
    }
    return true;
  }
  if (!anchor) {
    return range(0, shorter.length, 0, longer.length) ? result : undefined;
  }
  const { shorter: left, longer: right } = anchor;
  if (shorter[left] !== longer[right]) return;
  if (!range(0, left, 0, right)) return;
  result[left] = right;
  return range(left + 1, shorter.length, right + 1, longer.length)
    ? result
    : undefined;
}

/** Only additions or only removals retain objects. Reorders get new keys.
 * The reply's current anchors duplicates; a newly returned current can retain
 * the old selection only when its position in the new list is unambiguous. */
export function reconcileSavedOccurrences<T extends { songId: string }>(
  known: T[],
  beforeIndex: number,
  songIds: readonly string[],
  currentIndex: number,
  create: (songId: string) => T,
): { entries: T[]; visibilityOnly: boolean } {
  const same = known.length === songIds.length &&
    known.every((entry, index) => entry.songId === songIds[index]);
  if (same) return { entries: known, visibilityOnly: true };
  const fresh = () => ({
    entries: songIds.map(create),
    visibilityOnly: false,
  });
  if (known.length === songIds.length) return fresh();
  const oldIds = known.map(({ songId }) => songId);
  const added = known.length < songIds.length;
  const shorter = added ? oldIds : songIds;
  const longer = added ? songIds : oldIds;
  const current = known[beforeIndex];
  const anchor = current && current.songId === songIds[currentIndex]
    ? {
      shorter: added ? beforeIndex : currentIndex,
      longer: added ? currentIndex : beforeIndex,
    }
    : undefined;
  const positions = subsequencePositions(shorter, longer, anchor);
  if (!positions) return fresh();
  const links: (number | undefined)[] = added
    ? Array(songIds.length).fill(undefined)
    : positions;
  if (added) {
    for (const [oldIndex, newIndex] of positions.entries()) {
      links[newIndex] = oldIndex;
    }
  }
  const duplicates = new Set(oldIds).size < oldIds.length ||
    new Set(songIds).size < songIds.length;
  if (duplicates && current && !anchor) {
    if (!added || links[currentIndex] !== undefined) return fresh();
    const latest = subsequencePositions(
      [...shorter].reverse(),
      [...longer].reverse(),
    )!;
    const lastCurrent = longer.length - 1 -
      latest[shorter.length - 1 - beforeIndex];
    if (positions[beforeIndex] !== lastCurrent) return fresh();
  }
  return {
    entries: songIds.map((id, index) => {
      const previous = links[index];
      return previous === undefined ? create(id) : known[previous];
    }),
    visibilityOnly: true,
  };
}
