/** Generic, permanent integer allocation. Hats supply protocol ranges and hints. */
export interface IntegerIdCandidate {
  id: string;
  preferred: number;
}

export interface IntegerIdState {
  version: 1;
  maximum: number;
  entries: [string, number][];
  reserved: number[];
}

export const INTEGER_IDS_PREFIX = '@core/integer-ids/';

export function integerIdsKey(namespace: string): string {
  if (typeof namespace !== 'string' || !namespace || namespace.includes('\0')) {
    throw new Error('Invalid integer ID namespace');
  }
  return INTEGER_IDS_PREFIX + namespace;
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && !id.includes('\0');
}

function inRange(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 0 && value <= maximum;
}

/** Pure and copy-on-write: failed validation/exhaustion never mutates old state. */
export function allocateIntegerIds(
  persisted: unknown,
  candidates: readonly IntegerIdCandidate[],
  maximum: number,
): { state: IntegerIdState; ids: Record<string, number> } {
  if (!Number.isSafeInteger(maximum) || maximum < 0) {
    throw new Error('Invalid integer ID maximum');
  }
  const entries = new Map<string, number>();
  const reserved = new Set<number>();
  if (persisted !== null) {
    if (
      !persisted || typeof persisted !== 'object' ||
      !('version' in persisted) || persisted.version !== 1 ||
      !('maximum' in persisted) || persisted.maximum !== maximum ||
      !('entries' in persisted) || !Array.isArray(persisted.entries) ||
      !('reserved' in persisted) || !Array.isArray(persisted.reserved)
    ) throw new Error('Invalid persisted integer IDs');
    for (const n of persisted.reserved) {
      if (!inRange(n, maximum) || reserved.has(n)) {
        throw new Error('Invalid persisted integer IDs');
      }
      reserved.add(n);
    }
    const assigned = new Set<number>();
    for (const entry of persisted.entries) {
      if (
        !Array.isArray(entry) || entry.length !== 2 || !validId(entry[0]) ||
        !inRange(entry[1], maximum) || entries.has(entry[0]) ||
        assigned.has(entry[1]) || !reserved.has(entry[1])
      ) throw new Error('Invalid persisted integer IDs');
      entries.set(entry[0], entry[1]);
      assigned.add(entry[1]);
    }
  }
  if (!Array.isArray(candidates)) {
    throw new Error('Invalid integer ID candidates');
  }
  const batch = new Map<string, number>();
  const counts = new Map<number, number>();
  for (const candidate of candidates) {
    if (
      !candidate || !validId(candidate.id) ||
      !inRange(candidate.preferred, maximum) || batch.has(candidate.id)
    ) throw new Error('Invalid integer ID candidate');
    batch.set(candidate.id, candidate.preferred);
    counts.set(candidate.preferred, (counts.get(candidate.preferred) ?? 0) + 1);
  }
  // Reserve the whole batch first, so overflow cannot steal a legacy number.
  const previouslyReserved = new Set(reserved);
  for (const preferred of batch.values()) reserved.add(preferred);
  let next = 0;
  for (const id of [...batch.keys()].sort()) {
    if (entries.has(id)) continue;
    const preferred = batch.get(id)!;
    if (!previouslyReserved.has(preferred) && counts.get(preferred) === 1) {
      entries.set(id, preferred);
    } else {
      while (next <= maximum && reserved.has(next)) next++;
      if (next > maximum) throw new Error('Integer ID range exhausted');
      entries.set(id, next);
      reserved.add(next);
    }
  }
  return {
    state: {
      version: 1,
      maximum,
      entries: [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      reserved: [...reserved].sort((a, b) => a - b),
    },
    ids: Object.fromEntries(
      [...batch.keys()].map((id) => [id, entries.get(id)!]),
    ),
  };
}
