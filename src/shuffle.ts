import type { QueueEntry } from './queue-source.ts';
import type { RandomSource } from './random-source.ts';

export type ShuffleMethod = 'melofon' | 'preshuffle' | 'random';

const offsetResolution = 0x100000000;

export function fisherYates<T>(items: readonly T[], rng: RandomSource): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function spreadKey(
  entry: QueueEntry,
): { artist: string; album: string } {
  if (entry.facts.kind !== 'song') {
    return { artist: `entry:${entry.id}`, album: `entry:${entry.id}` };
  }
  const song = entry.facts.song;
  return {
    artist: song.artistId === null
      ? `name:${(song.artistName ?? '').toLowerCase()}`
      : `artist:${song.artistId}`,
    album: `album:${song.albumId}`,
  };
}

function groupBy(
  entries: readonly QueueEntry[],
  key: (entry: QueueEntry) => string,
): QueueEntry[][] {
  const groups = new Map<string, QueueEntry[]>();
  for (const entry of entries) {
    const id = key(entry);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(entry);
  }
  return [...groups.values()];
}

function spreadGroups(groups: QueueEntry[][], rng: RandomSource): QueueEntry[] {
  // Unique uniform group ranks keep coincident grids interleaved without
  // favoring input order even when the offsets are exactly equal.
  const positions = fisherYates(groups, rng).flatMap((group, tie) => {
    const offset = BigInt(rng.int(offsetResolution));
    const size = BigInt(group.length);
    return group.map((entry, j) => ({
      entry,
      numerator: offset + BigInt(j) * BigInt(offsetResolution),
      size,
      tie,
    }));
  });
  function comparePositions(
    a: typeof positions[number],
    b: typeof positions[number],
  ) {
    const left = a.numerator * b.size;
    const right = b.numerator * a.size;
    return left < right ? -1 : left > right ? 1 : a.tie - b.tie;
  }
  // Each group's grid contributes at most one entry per bucket; independent
  // offsets give constant expected bucket load and second moment. Sorting
  // only within buckets keeps the exact order in expected linear work.
  const buckets: (typeof positions)[] = new Array(positions.length);
  const count = BigInt(positions.length);
  for (const position of positions) {
    const bucket = Number(
      position.numerator * count / (position.size * BigInt(offsetResolution)),
    );
    (buckets[bucket] ??= []).push(position);
  }
  return buckets.flatMap((bucket) =>
    bucket.sort(comparePositions).map(({ entry }) => entry)
  );
}

export function spreadOrder(
  entries: readonly QueueEntry[],
  rng: RandomSource,
): QueueEntry[] {
  return spreadGroups(
    groupBy(entries, (entry) => spreadKey(entry).artist).map((artist) =>
      spreadGroups(
        groupBy(artist, (entry) => spreadKey(entry).album).map((album) =>
          fisherYates(album, rng)
        ),
        rng,
      )
    ),
    rng,
  );
}

export function mixInto(
  upcoming: readonly QueueEntry[],
  added: readonly QueueEntry[],
  method: ShuffleMethod,
  rng: RandomSource,
  current?: QueueEntry,
): QueueEntry[] {
  if (method === 'random') return [...upcoming, ...added];
  if (!added.length) return [...upcoming];
  const ordered = method === 'melofon'
    ? spreadOrder(added, rng)
    : fisherYates(added, rng);
  const merged = mergeRandomly(upcoming, ordered, rng);
  return method === 'melofon'
    ? separateMixedArtists(merged, added, rng, current)
    : merged;
}

function mergeRandomly<T>(
  existing: readonly T[],
  added: readonly T[],
  rng: RandomSource,
): T[] {
  const result: T[] = [];
  let i = 0;
  let j = 0;
  // Choose a uniform subset of slots for the additions; both orders survive.
  while (i < existing.length && j < added.length) {
    const remainingNew = added.length - j;
    const remaining = existing.length - i + remainingNew;
    result.push(rng.int(remaining) < remainingNew ? added[j++] : existing[i++]);
  }
  return result.concat(existing.slice(i), added.slice(j));
}

// Each node represents its following gap. The head is pinned to the current
// song (or to the start of the upcoming zone if there is no current song).
type Gap = { artist?: string; entry?: QueueEntry; prev?: Gap; next?: Gap };

function eligibleGap(gap: Gap, artist: string): boolean {
  return gap.artist !== artist && gap.next?.artist !== artist;
}

function hasArtistNeighbor(node: Gap): boolean {
  return node.prev?.artist === node.artist || node.next?.artist === node.artist;
}

class GapIndex {
  private slots: Gap[] = [];
  private positions = new Map<Gap, number>();

  constructor(private artist: string, gaps: readonly Gap[]) {
    for (const gap of gaps) this.update(gap);
  }

  update(gap: Gap) {
    const at = this.positions.get(gap);
    if (eligibleGap(gap, this.artist)) {
      if (at === undefined) {
        this.positions.set(gap, this.slots.length);
        this.slots.push(gap);
      }
    } else if (at !== undefined) {
      const last = this.slots.pop()!;
      if (last !== gap) {
        this.slots[at] = last;
        this.positions.set(last, at);
      }
      this.positions.delete(gap);
    }
  }

  pick(rng: RandomSource): Gap | undefined {
    return this.slots.length
      ? this.slots[rng.int(this.slots.length)]
      : undefined;
  }
}

function pickEligibleGap(
  gaps: readonly Gap[],
  artist: string,
  rng: RandomSource,
  index?: GapIndex,
): Gap | undefined {
  if (index) return index.pick(rng);
  // Light artists block at most half the gaps. Bound the retries: the scan
  // happens with probability at most 1/gaps.length and preserves uniformity.
  for (
    let remaining = gaps.length;
    remaining > 1;
    remaining = Math.ceil(remaining / 2)
  ) {
    const gap = gaps[rng.int(gaps.length)];
    if (eligibleGap(gap, artist)) return gap;
  }
  const eligible = gaps.filter((gap) => eligibleGap(gap, artist));
  return eligible.length ? eligible[rng.int(eligible.length)] : undefined;
}

function relocateGap(node: Gap, left: Gap): Gap {
  const prev = node.prev!;
  prev.next = node.next;
  if (node.next) node.next.prev = prev;
  node.next = left.next;
  if (node.next) node.next.prev = node;
  left.next = node;
  node.prev = left;
  return prev;
}

function separateMixedArtists(
  merged: readonly QueueEntry[],
  added: readonly QueueEntry[],
  rng: RandomSource,
  current?: QueueEntry,
): QueueEntry[] {
  const head: Gap = { artist: current && spreadKey(current).artist };
  const gaps = [head];
  const byId = new Map<number, Gap>();
  for (const entry of merged) {
    const prev = gaps.at(-1)!;
    const node = { artist: spreadKey(entry).artist, entry, prev };
    prev.next = node;
    gaps.push(node);
    byId.set(entry.id, node);
  }
  const counts = new Map<string, number>();
  for (const { artist } of gaps) {
    if (artist !== undefined) counts.set(artist, 1 + (counts.get(artist) ?? 0));
  }
  // Only a constant number of artists can block more than half the gaps.
  const indexes = new Map<string, GapIndex>();
  for (const [artist, count] of counts) {
    if (4 * count > gaps.length) {
      indexes.set(artist, new GapIndex(artist, gaps));
    }
  }
  for (const { id } of added) {
    const node = byId.get(id)!;
    const artist = node.artist!;
    if (!hasArtistNeighbor(node)) continue;
    // Both gaps touching this node are ineligible. The gap left after
    // unlinking it is also ineligible because a neighbor shares its artist.
    const left = pickEligibleGap(gaps, artist, rng, indexes.get(artist));
    if (!left) continue;
    const prev = relocateGap(node, left);
    for (const index of indexes.values()) {
      index.update(prev);
      index.update(node);
      index.update(left);
    }
  }
  const result: QueueEntry[] = [];
  for (let node = head.next; node; node = node.next) result.push(node.entry!);
  return result;
}

export function restoreOriginalOrder<T extends { id: number }>(
  list: readonly T[],
  originalPos: ReadonlyMap<number, number>,
): T[] {
  return [...list].sort(function comparePositions(a, b) {
    const left = originalPos.get(a.id) ?? Infinity;
    const right = originalPos.get(b.id) ?? Infinity;
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

export function orderAfterShuffleOff<T extends { id: number }>(
  list: readonly T[],
  currentIndex: number | null,
  originalPos: ReadonlyMap<number, number>,
  roundHistory: readonly number[] = [],
): T[] {
  if (currentIndex === null) return restoreOriginalOrder(list, originalPos);
  const current = list[currentIndex];
  const pivot = originalPos.get(current.id) ?? -1;
  const history = new Set(roundHistory);
  const played = list.slice(0, currentIndex);
  const unplayed: T[] = [];
  for (const entry of list.slice(currentIndex + 1)) {
    (history.has(entry.id) ? played : unplayed).push(entry);
  }
  const upcoming = restoreOriginalOrder(unplayed, originalPos);
  return [
    ...played,
    current,
    ...upcoming.filter((entry) =>
      (originalPos.get(entry.id) ?? Infinity) > pivot
    ),
    ...upcoming.filter((entry) =>
      (originalPos.get(entry.id) ?? Infinity) <= pivot
    ),
  ];
}

export function pickRandom<T extends { id: number }>(
  pool: readonly T[],
  currentId: number | undefined,
  rng: RandomSource,
): T | undefined {
  if (!pool.length) return undefined;
  const index = rng.int(pool.length);
  return pool[(index + (pool[index].id === currentId ? 1 : 0)) % pool.length];
}
