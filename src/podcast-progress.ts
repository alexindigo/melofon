import type { Store } from './store/index.ts';
import type { PodcastProgressRow } from './store/podcast-progress.ts';
import type { Notify } from './notify.ts';
import { type Log, scopedLog } from './logging.ts';
import { createOperationScope } from './operations.ts';

export type { PodcastProgressRow } from './store/podcast-progress.ts';
export type ProgressPatch = { positionMs: number } | { isPlayed: boolean };
export type ProgressIdentity = Readonly<{ userId: string; episodeId: string }>;
export interface ProgressCapture {
  userId: string | null | undefined;
  episodeId: string;
  positionMs: number | Promise<number>;
  durationMs: number | null;
  naturalEnd?: boolean;
  /** Internal playback admission, never an HTTP progress field. */
  moved?: boolean | Promise<boolean>;
}
type PendingProgress = Readonly<{
  row: PodcastProgressRow | null;
  write: boolean;
}>;
type ProgressLane = Readonly<{
  saved: Promise<PodcastProgressRow | null>;
  tail: Promise<unknown>;
}>;

export function episodeIsPlayed(
  positionMs: number,
  durationMs: number | null,
  naturalEnd = false,
): boolean {
  return naturalEnd || (durationMs !== null && Number.isFinite(durationMs) &&
    durationMs > 0 &&
    durationMs - positionMs <= Math.min(60000, durationMs * 0.05));
}

/** A new occurrence resumes from qualified facts, never a raw outgoing offset. */
export async function capturedResumePosition(
  facts: Pick<ProgressCapture, 'positionMs' | 'durationMs' | 'naturalEnd'>,
): Promise<number> {
  const positionMs = await facts.positionMs;
  return episodeIsPlayed(positionMs, facts.durationMs, facts.naturalEnd)
    ? 0
    : positionMs;
}

export function progressPatch(input: unknown): ProgressPatch {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Expected one progress field');
  }
  const keys = Object.keys(input);
  const patch = input as Record<string, unknown>;
  if (keys.length !== 1) throw new TypeError('Expected one progress field');
  if (
    keys[0] === 'positionMs' && Number.isSafeInteger(patch.positionMs) &&
    (patch.positionMs as number) >= 0
  ) {
    return { positionMs: patch.positionMs as number };
  }
  if (keys[0] === 'isPlayed' && typeof patch.isPlayed === 'boolean') {
    return { isPlayed: patch.isPlayed };
  }
  throw new TypeError('Invalid progress field');
}

/** Per-person/episode acceptance order, independent of unrelated native receipts. */
export function createPodcastProgress(
  store: Pick<Store, 'podcastProgress'>,
  notify: Notify,
  log: Log = scopedLog('podcast-progress'),
) {
  const scope = createOperationScope('Podcast progress');
  // Facts depend only on earlier captures for the same person/episode. Native
  // receipts for unrelated keys cannot hold up their pending resume positions.
  const writeLanes = new Map<string, ProgressLane>();
  const pending = new Map<string, Promise<PendingProgress>>();
  const subscribers = new Set<(identity: ProgressIdentity) => void>();
  function subscribe(listener: (identity: ProgressIdentity) => void) {
    if (scope.closed) throw new Error('Podcast progress is closed');
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  }
  function logicalChange(userId: string, episodeId: string) {
    const identity = Object.freeze({ userId, episodeId });
    for (const listener of [...subscribers]) {
      if (scope.closed) break;
      try {
        listener(identity);
      } catch (error) {
        // Acceptance and persistence survive a broken private consumer.
        log.event('podcast_failed', { error });
      }
    }
  }
  function key(userId: string, episodeId: string) {
    return JSON.stringify([userId, episodeId]);
  }
  // Already-admitted writes use this bare helper even after public intake closes.
  async function readProgress(
    userId: string,
    episodeId: string,
    from: Pick<Store['podcastProgress'], 'getMany'> =
      store.podcastProgress.forWriting,
  ) {
    return (await from.getMany(userId, [episodeId]))[episodeId] ?? null;
  }
  function pendingOrDurableProgress(
    userId: string,
    episodeId: string,
    accepted: Promise<PendingProgress> | undefined,
    from?: Pick<Store['podcastProgress'], 'getMany'>,
  ): Promise<PodcastProgressRow | null> {
    // A failed native receipt supplies no row. Recover only that failure;
    // a failed durable read must still reject the admitted operation.
    return accepted
      ? accepted.then(
        (facts) => facts.row,
        () => readProgress(userId, episodeId, from),
      )
      : readProgress(userId, episodeId, from);
  }
  function get(userId: string, episodeId: string) {
    return scope.run(() =>
      readProgress(userId, episodeId, store.podcastProgress)
    );
  }
  function getMany(userId: string, episodeIds: string[]) {
    return scope.run(() => store.podcastProgress.getMany(userId, episodeIds));
  }
  function started(userId: string) {
    return scope.run(() => store.podcastProgress.started(userId));
  }
  function markPlayed(userId: string, episodeId: string) {
    return scope.run(() =>
      accept(
        userId,
        episodeId,
        (before) =>
          before && !before.isPlayed
            ? { positionMs: before.positionMs, isPlayed: true }
            : null,
        undefined,
        true,
      )
    );
  }
  function accept(
    userId: string,
    episodeId: string,
    compute: (
      previous: PodcastProgressRow | null,
      durationMs: number | null,
    ) =>
      | Omit<PodcastProgressRow, 'changedAtMs'>
      | null
      | Promise<Omit<PodcastProgressRow, 'changedAtMs'> | null>,
    failed?: (error: unknown) => void,
    deferredChange = false,
  ) {
    const id = key(userId, episodeId);
    const previous = pending.get(id);
    const predecessor = writeLanes.get(id);
    async function computeProgress(
      readBefore: () => Promise<PodcastProgressRow | null>,
    ): Promise<PendingProgress> {
      const target = await store.podcastProgress.forWriting.target(
        userId,
        episodeId,
      );
      if (!target) return { row: null, write: false };
      const before = await readBefore();
      const update = await compute(before, target.durationMs);
      // A skipped conditional slot carries the preceding logical row forward,
      // but has no write, timestamp or committed event of its own.
      if (!update) return { row: before, write: false };
      if (deferredChange) logicalChange(userId, episodeId);
      return {
        row: { ...update, changedAtMs: Date.now() },
        write: true,
      };
    }
    const facts = Promise.resolve().then(() =>
      computeProgress(() =>
        pendingOrDurableProgress(userId, episodeId, previous)
      )
    );
    // A receipt may reject before its turn on this key's writer.
    void facts.catch(() => {});
    pending.set(id, facts);
    const saved = (predecessor?.tail ?? Promise.resolve()).then(async () => {
      let { row, write } = await facts;
      if (!write && predecessor) {
        // The scheduling tail absorbs errors, but a skip needs the actual
        // predecessor outcome. Recovery stays inside this key's writer slot.
        const before = await predecessor.saved.then(
          (committed) => committed,
          () => readProgress(userId, episodeId),
        );
        ({ row, write } = await computeProgress(() => Promise.resolve(before)));
      }
      if (!write || !row) return row;
      const committed = await store.podcastProgress.set(userId, episodeId, row);
      if (committed) {
        notify.emit(['podcast-progress'], { 'podcast-progress': [episodeId] }, {
          userId,
        });
      }
      return committed;
    }).finally(() => {
      if (pending.get(id) === facts) pending.delete(id);
    });
    const tail = saved.catch((error) => failed?.(error)).finally(() => {
      if (writeLanes.get(id) === lane) writeLanes.delete(id);
    });
    const lane = { saved, tail };
    writeLanes.set(id, lane);
    // Pending facts and writer order exist before a synchronous dependency
    // consumer can resolve the new place or accept another fact.
    if (!deferredChange) logicalChange(userId, episodeId);
    return saved;
  }
  function patch(userId: string, episodeId: string, input: ProgressPatch) {
    return scope.run(() => {
      const update = progressPatch(input);
      return accept(
        userId,
        episodeId,
        (before, durationMs) =>
          'positionMs' in update
            ? {
              positionMs: update.positionMs,
              isPlayed: episodeIsPlayed(update.positionMs, durationMs),
            }
            : {
              positionMs: before?.positionMs ?? 0,
              isPlayed: update.isPlayed,
            },
      );
    });
  }
  function capture(input: ProgressCapture): void {
    // Copy at admission; callers may reuse their own object after publication.
    const facts = { ...input };
    if (scope.closed) throw new Error('Podcast progress is closed');
    if (!facts.userId || facts.moved === false) return;
    // Observe an early rejected cutoff even while an older receipt is pending.
    const position = Promise.resolve(facts.positionMs);
    void position.catch(() => {});
    if (facts.moved instanceof Promise) void facts.moved.catch(() => {});
    void scope.run(() =>
      accept(facts.userId!, facts.episodeId, async () => {
        if (facts.moved !== undefined && !await facts.moved) {
          return null;
        }
        const { positionMs } = progressPatch({
          positionMs: await position,
        }) as { positionMs: number };
        return {
          positionMs,
          isPlayed: episodeIsPlayed(
            positionMs,
            facts.durationMs,
            facts.naturalEnd,
          ),
        };
      }, (error) =>
        log.event('podcast_failed', { error }), facts.moved instanceof Promise)
    ).catch(() => {});
  }
  function resumePosition(
    userId: string | null | undefined,
    episodeId: string,
  ) {
    return scope.run(async () => {
      if (!userId || !await store.podcastProgress.target(userId, episodeId)) {
        return 0;
      }
      const accepted = pending.get(key(userId, episodeId));
      const row = await pendingOrDurableProgress(
        userId,
        episodeId,
        accepted,
        store.podcastProgress,
      );
      return row && !row.isPlayed ? row.positionMs : 0;
    });
  }
  async function drain() {
    while (writeLanes.size) {
      await Promise.all([...writeLanes.values()].map((lane) => lane.tail));
    }
  }
  return {
    get,
    getMany,
    started,
    markPlayed,
    patch,
    capture,
    subscribe,
    resumePosition,
    drain,
    close() {
      subscribers.clear();
      return scope.close().then(drain);
    },
  };
}
export type PodcastProgress = ReturnType<typeof createPodcastProgress>;
