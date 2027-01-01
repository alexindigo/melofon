// What the household session concludes from its observations. Pure logic: no
// clock, network or process access, so tests/household-checks.test.ts covers it.
import type { QueueItem, Song } from '../../web/src/protocol/types.ts';

/** Left sample of the radio station; songs use `songCode`. */
export const RADIO_CODE = 200;
export const songCode = (song: number) => 1000 + song * 100;

export type Mark = { code: number; second: number };
export type Heard = Mark & { atMs: number };

/** The first stereo sample of decoded audio. Every test song holds its own
 * number on the left and the elapsed second on the right. */
export function readMark(pcm: Uint8Array): Mark | null {
  if (pcm.length < 4) return null;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  return { code: view.getInt16(0, true), second: view.getInt16(2, true) };
}

/** Reproducible choices: one printed seed gives one sequence. */
export function createRandom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    below: (limit: number) => Math.floor(next() * limit),
    chance: (probability: number) => next() < probability,
    pick: <T>(values: readonly T[]): T =>
      values[Math.floor(next() * values.length)],
    weighted<T extends string>(weights: Record<T, number>): T {
      const entries = Object.entries(weights) as [T, number][];
      let at = next() * entries.reduce((sum, [, weight]) => sum + weight, 0);
      for (const [name, weight] of entries) if ((at -= weight) < 0) return name;
      return entries[entries.length - 1][0];
    },
  };
}

/** Reports a condition once it has held for its whole limit. Time during which
 * the host itself stalled does not count towards any limit, and neither does
 * most of a long gap between observations: nobody saw what happened in it. */
export function createHolds(maxGapMs = 5_000) {
  const held = new Map<
    string,
    { ms: number; reported: boolean; seen: number }
  >();
  let last: number | undefined;
  let round = 0;
  return {
    /** One observation: `active` maps each condition to its limit in ms. */
    observe(atMs: number, active: Map<string, number>, stalledMs = 0) {
      const passed = last === undefined
        ? 0
        : Math.min(maxGapMs, Math.max(0, atMs - last - stalledMs));
      last = atMs;
      round++;
      const due: string[] = [];
      for (const [name, limit] of active) {
        const entry = held.get(name);
        if (!entry) {
          held.set(name, { ms: 0, reported: limit <= 0, seen: round });
          if (limit <= 0) due.push(name);
          continue;
        }
        entry.ms += passed;
        entry.seen = round;
        if (entry.ms >= limit && !entry.reported) {
          entry.reported = true;
          due.push(name);
        }
      }
      for (const [name, entry] of held) {
        if (entry.seen !== round) held.delete(name);
      }
      return due;
    },
  };
}

/** Times during which the driver itself did not run, for example in a blocking
 * write: whatever it waited for may have been ready long before. */
export function createStandstills(limitMs = 1000) {
  type Gap = { from: number; to: number };
  const found: Gap[] = [];
  let last: number | undefined;
  /** The time which these gaps have in common with `from` to `to`. */
  const shared = (gaps: Gap[], from: number, to: number) =>
    gaps.reduce(
      (sum, gap) =>
        sum + Math.max(0, Math.min(to, gap.to) - Math.max(from, gap.from)),
      0,
    );
  return {
    /** The driver runs now. Call it often, and before judging a duration.
     * Returns the standstill which has just ended, if there was one. */
    seen(atMs: number) {
      const gap = last !== undefined && atMs - last > limitMs
        ? { from: last, to: atMs }
        : undefined;
      if (gap) found.push(gap);
      last = Math.max(last ?? atMs, atMs);
      return gap;
    },
    within: (from: number, to: number) => shared(found, from, to),
    /** Only of the standstill during which `atMs` passed. After an earlier one
     * the driver ran again in time. */
    across: (atMs: number, from: number, to: number) =>
      shared(
        found.filter((gap) => gap.from <= atMs && atMs < gap.to),
        from,
        to,
      ),
    summary() {
      const lengths = found.map(({ from, to }) => to - from);
      return {
        count: lengths.length,
        totalMs: lengths.reduce((sum, length) => sum + length, 0),
        longestMs: Math.max(0, ...lengths),
      };
    },
  };
}

export type PlayerFacts = {
  state: 'starting' | 'playing' | 'paused' | 'stopped';
  positionMs: number;
  durationMs?: number;
  loopsCurrent?: boolean;
  /** The crossfade which this entry can really use; episodes have none. */
  crossfadeMs?: number;
  observedAtMs?: number;
  current: { entryId: string; code: number } | null;
  speakers: string[];
};
export type SpeakerFacts = {
  /** Reachable long enough that the server had time to reconnect. */
  healthy: boolean;
  heard: Heard | null;
  uncertaintyMs?: number | null;
};
export type Intent = 'play' | 'quiet' | 'unknown';

export function entryCanRepeat(
  repeat: string,
  isShuffleEnabled: boolean,
  entries: number,
): boolean {
  return repeat === 'single' ||
    repeat === 'all' && (isShuffleEnabled || entries === 1);
}

const LOOP_TOLERANCE_MS = 1500;

/** The longest time which an entry sounds together with its successor. It may
 * be shorter, down to nothing: the ending copy holds back only what it has not
 * yet given out, and the next one gives only what is decoded in time. */
export function longestOverlapMs(facts: PlayerFacts): number {
  const { crossfadeMs = 0, durationMs = 0 } = facts;
  return Math.max(0, Math.min(crossfadeMs, durationMs ?? 0));
}

/** Repeating the same occurrence keeps its entry ID but wraps the media clock.
 * The next copy has already sounded during the overlap, so it goes on there and
 * not at zero. Require the observed elapsed time to explain that wrap, not just
 * a low value. */
export function isNaturalRepeat(
  before: PlayerFacts,
  now: PlayerFacts,
): boolean {
  const duration = now.durationMs ?? 0;
  if (
    !now.loopsCurrent || duration <= 0 ||
    before.current?.entryId !== now.current?.entryId ||
    before.observedAtMs === undefined || now.observedAtMs === undefined
  ) return false;
  const elapsed = now.observedAtMs - before.observedAtMs;
  const sinceEnd = before.positionMs + elapsed - duration;
  if (elapsed < 0 || sinceEnd < -LOOP_TOLERANCE_MS) return false;
  const overlap = longestOverlapMs(now);
  // A long gap between observations may hide more loops. Each lasts at least
  // what its overlaps leave, and two of them never less than the entry.
  for (
    let hidden = 0;
    hidden * (duration - overlap) <= sinceEnd + LOOP_TOLERANCE_MS &&
    hidden <= 2 * sinceEnd / duration + 1;
    hidden++
  ) {
    const headStart = now.positionMs - sinceEnd + hidden * duration;
    if (
      headStart >= -LOOP_TOLERANCE_MS &&
      headStart <= (hidden + 1) * overlap + LOOP_TOLERANCE_MS
    ) return true;
  }
  return false;
}

/** During an overlap the sample is a blend of two seconds and names neither.
 * One second more covers the marks' whole seconds and late readings. */
function mayOverlap(now: PlayerFacts): boolean {
  const overlap = longestOverlapMs(now);
  return overlap > 0 &&
    now.positionMs >= (now.durationMs ?? 0) - overlap - 1000;
}

export type PositionCounts = { compared: number; skippedInOverlap: number };

/** Conditions which are wrong if they last, with how long they may last. */
export function playerConditions(input: {
  atMs: number;
  intent: Intent;
  /** Nothing was changed on this player for this long. */
  settledMs: number;
  before: PlayerFacts | null;
  now: PlayerFacts;
  speakers: Map<string, SpeakerFacts>;
  crossfading: boolean;
  /** How many readings of a speaker's second were compared, and how many not. */
  counts?: PositionCounts;
}): Map<string, number> {
  const { atMs, now, before } = input;
  const found = new Map<string, number>();
  const members = now.speakers.flatMap((id) => {
    const speaker = input.speakers.get(id);
    return speaker?.healthy ? [{ id, heard: speaker.heard }] : [];
  });
  if (!members.length) return found;
  const running = now.state === 'playing' || now.state === 'starting';
  if (
    before && now.current && before.current?.entryId === now.current.entryId &&
    input.settledMs >= 5000 && before.positionMs - now.positionMs > 3000 &&
    !isNaturalRepeat(before, now)
  ) {
    found.set('position-jump', 0);
  }
  if (input.intent === 'play' && !running) found.set('not-playing', 45_000);
  if (!running || !now.current) return found;
  if (
    before?.current?.entryId === now.current.entryId &&
    before.positionMs === now.positionMs
  ) found.set('position-stuck', 45_000);
  for (const { id, heard } of members) {
    if (!heard || atMs - heard.atMs > 5_000) {
      found.set(`silent:${id}`, 60_000);
      continue;
    }
    if (input.settledMs < 5_000 || heard.code === 0) continue;
    if (heard.code !== now.current.code) {
      if (!input.crossfading) found.set(`wrong-song:${id}`, 15_000);
      else found.set(`wrong-song:${id}`, 30_000);
    } else if (heard.code !== RADIO_CODE && mayOverlap(now)) {
      if (input.counts) input.counts.skippedInOverlap++;
    } else if (heard.code !== RADIO_CODE) {
      if (input.counts) input.counts.compared++;
      // The mark has already rendered on the receiver's measured clock.
      const ahead = heard.second * 1000 - now.positionMs;
      const tolerance = 3000 + (input.speakers.get(id)?.uncertaintyMs ?? 0);
      if (Math.abs(ahead) > tolerance) {
        found.set(`wrong-position:${id}`, 15_000);
      }
    }
  }
  return found;
}

/** What a restart may not lose. */
export type Saved = {
  id: string;
  entries: string[];
  current: string | null;
  /** A live station has no position to return to. */
  positionMs: number | null;
  repeat: string;
  isShuffleEnabled: boolean;
  isConsumeEnabled: boolean;
  crossfadeMs: number;
  volume: number;
  speakers: string[];
  references?: Pick<QueueItem, 'entryId' | 'reference'>[];
  /** The player and its queue were never read at the same moment. */
  isMixed?: boolean;
};

/** A player and its queue come from two requests, between which a song may end.
 * Read again until both tell of the same moment, or say that they never did. */
export async function readTogether<
  P extends { queueVersion: number; current: { entryId: string } | null },
  Q extends { version: number; currentEntryId: string | null },
>(
  read: () => Promise<[P, Q]>,
): Promise<{ player: P; page: Q; isMixed: boolean }> {
  for (let left = 4;; left--) {
    const [player, page] = await read();
    const isMixed = player.queueVersion !== page.version ||
      (player.current?.entryId ?? null) !== page.currentEntryId;
    if (!isMixed || !left) return { player, page, isMixed };
  }
}

/** Whether all of these snapshots are of one moment each. If not, there is
 * nothing to compare, and that is counted. */
export function comparable(
  counts: { mixed?: number } | undefined,
  ...snapshots: Pick<Saved, 'isMixed'>[]
): boolean {
  if (!snapshots.some(({ isMixed }) => isMixed)) return true;
  if (counts?.mixed !== undefined) counts.mixed++;
  return false;
}

/** Occurrence identity and media identity are independent, including episodes. */
export function savedEntries(
  items: Pick<QueueItem, 'entryId' | 'reference'>[],
) {
  return {
    entries: items.map((item) => item.entryId),
    references: items.map(({ entryId, reference }) => ({ entryId, reference })),
  };
}

export function queueReferenceLosses(before: Saved, after: Saved): string[] {
  if (!before.references) return [];
  if (!after.references) {
    return [`player ${before.id} queue references missing after restart`];
  }
  const originals = new Map(
    before.references.map((item) => [item.entryId, item.reference]),
  );
  return (after.references ?? []).flatMap((item) =>
    JSON.stringify(originals.get(item.entryId)) ===
        JSON.stringify(item.reference)
      ? []
      : [`player ${before.id} reference changed for entry ${item.entryId}`]
  );
}

export function consumedEntriesSurvive(old: Saved, now: Saved) {
  if (
    JSON.stringify(old.entries) === JSON.stringify(now.entries)
  ) return now.current === null || now.entries.includes(now.current);
  if (now.entries.some((entry) => !old.entries.includes(entry))) return false;
  const from = old.entries.indexOf(old.current ?? '');
  if (
    now.current === null && from >= 0 &&
    JSON.stringify(now.entries) === JSON.stringify(old.entries.slice(0, from))
  ) {
    return null; // Exhaustion has no next current to compare in this snapshot.
  }
  // Random picks may go back before the old current, down to the last entry.
  if (
    old.isShuffleEnabled && from >= 0 && now.current === null &&
    !now.entries.length
  ) return null;
  if (!now.current || !now.entries.includes(now.current)) return false;
  if (old.repeat !== 'off') return null; // Failure fallthrough or a new round.
  let index = -1;
  if (
    !now.entries.every((entry) => {
      index = old.entries.indexOf(entry, index + 1);
      return index >= 0;
    })
  ) return false;
  if (old.isShuffleEnabled) return null; // The traversal history is not public.
  const removed = old.entries.length - now.entries.length;
  return from >= 0 && removed > 0 &&
    now.current === old.entries[from + removed] &&
    JSON.stringify(now.entries) ===
      JSON.stringify([
        ...old.entries.slice(0, from),
        ...old.entries.slice(from + removed),
      ]);
}

export function restartLosses(
  before: Saved[],
  after: Saved[],
  elapsedMs: number,
  toleranceMs: number,
  consumeCounts?: { comparisons: number; skipped: number; mixed?: number },
): string[] {
  const lost: string[] = [];
  for (const old of before) {
    const now = after.find(({ id }) => id === old.id);
    if (!now) {
      lost.push(`player ${old.id} is gone`);
      continue;
    }
    lost.push(...queueReferenceLosses(old, now));
    const same = (name: keyof Saved) => {
      const [a, b] = [old, now].map((row) => JSON.stringify(row[name]));
      if (a !== b) lost.push(`player ${old.id} ${name}: ${a} -> ${b}`);
    };
    for (
      const name of [
        'repeat',
        'isShuffleEnabled',
        'isConsumeEnabled',
        'crossfadeMs',
        'volume',
        'speakers',
      ] as const
    ) same(name);
    if (!comparable(consumeCounts, old, now)) continue;
    // Playback continues around the restart, so songs may have finished.
    const from = old.entries.indexOf(old.current ?? '');
    const moved = old.entries.indexOf(now.current ?? '');
    if (!old.isConsumeEnabled) same('entries');
    else {
      const survives = consumedEntriesSurvive(old, now);
      if (consumeCounts) {
        consumeCounts[survives === null ? 'skipped' : 'comparisons']++;
      }
      if (survives === null) continue;
      if (!survives) {
        lost.push(`player ${old.id} consumed entries lost or reordered`);
      }
    }
    if (old.current === now.current) {
      if ((now.positionMs ?? 0) < (old.positionMs ?? 0) - toleranceMs) {
        lost.push(
          `player ${old.id} position: ${old.positionMs} -> ${now.positionMs}`,
        );
      }
    } else if (
      moved < 0 || moved < from && old.repeat === 'off' &&
        !old.isShuffleEnabled ||
      elapsedMs < 1000
    ) same('current');
  }
  return lost;
}

/** Growth per hour from samples taken at quiet points: the median of all
 * pairwise slopes, which one odd sample cannot move. */
export function growthPerHour(samples: { atMs: number; value: number }[]) {
  const slopes: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) {
      const hours = (samples[j].atMs - samples[i].atMs) / 3_600_000;
      if (hours > 0) {
        slopes.push((samples[j].value - samples[i].value) / hours);
      }
    }
  }
  if (!slopes.length) return 0;
  slopes.sort((a, b) => a - b);
  const middle = slopes.length >> 1;
  return slopes.length % 2
    ? slopes[middle]
    : (slopes[middle - 1] + slopes[middle]) / 2;
}

export type ResourceSample = {
  atMs: number;
  run: number;
  pid: number;
  [name: string]: number;
};
/** Never interpolate across a process boundary or invent a missing estimate. */
export function processGrowth(samples: ResourceSample[]) {
  const runs = [...new Set(samples.map((s) => s.run))];
  return runs.map((run) => {
    const rows = samples.filter((s) => s.run === run);
    const pid = rows[0].pid;
    const comparable = new Set(rows.map((s) => s.atMs)).size >= 3 &&
      rows.every((s) => s.pid === pid);
    return {
      run,
      pid,
      samples: rows.length,
      growthPerHour: comparable
        ? Object.fromEntries(
          Object.keys(rows[0])
            .filter((key) => !['atMs', 'run', 'pid'].includes(key))
            .map((
              key,
            ) => [
              key,
              Math.round(
                growthPerHour(
                  rows.map((s) => ({ atMs: s.atMs, value: s[key] })),
                ),
              ),
            ]),
        )
        : 'not measured',
    };
  });
}
export type ProbeSample = {
  /** Time since the server last answered. */
  serverSilentMs: number;
  /** The same for a plain HTTP server beside it, on the same host. */
  controlSilentMs: number;
  /** How late the probe's own timer ran. */
  lateMs: number;
};

/** The server is frozen only while an equal, idle neighbor keeps answering. */
export function judgeProbe(
  sample: ProbeSample,
  limitMs: number,
): 'ok' | 'host-stall' | 'frozen' {
  if (sample.lateMs > 1_000 || sample.controlSilentMs > 2_000) {
    return 'host-stall';
  }
  return sample.serverSilentMs > limitMs ? 'frozen' : 'ok';
}

/** Whether a silence of the server is explained by the disk below it: a small
 * flush beside it took most of the same time. */
export function diskExplains(lastedMs: number, flushMs: number): boolean {
  return flushMs >= 2_000 && flushMs >= lastedMs / 2;
}

export interface PersonalFacts {
  playlists: { id: string; name: string; songs: string[] }[];
  favorites: string[];
  plays: Record<string, number>;
}

export function songPersonalFacts(songs: Pick<Song, 'id' | 'personal'>[]) {
  return {
    favorites: songs.filter((song) => song.personal.isStarred).map((song) =>
      song.id
    ).sort(),
    plays: Object.fromEntries(
      songs.map((song) => [song.id, song.personal.playCount]),
    ),
  };
}

export function persistentLosses(
  before: PersonalFacts,
  after: PersonalFacts,
): string[] {
  const lost: string[] = [];
  for (const key of ['playlists', 'favorites'] as const) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      lost.push(`${key} changed across restart`);
    }
  }
  for (const [id, count] of Object.entries(before.plays)) {
    if ((after.plays[id] ?? -1) < count) {
      lost.push(`plays for ${id}: ${count} -> ${after.plays[id]}`);
    }
  }
  return lost;
}
