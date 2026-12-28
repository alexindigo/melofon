import type { Sessions } from './sessions.ts';
import type { Notify } from './notify.ts';
import type { State } from './state.ts';
import { createOperationScope } from './operations.ts';
import { type QueueClock, systemClock } from './lookups/queue.ts';

interface PodcastReport {
  userId: string;
  client: string;
  episodeId: string;
  state: 'starting' | 'playing' | 'paused' | 'stopped';
  positionMs: number;
  durationMs: number | null;
  playbackRate: number;
  ignoreScrobble: boolean;
}
interface LastReport {
  userId: string;
  positionMs: number;
  expires: number;
  settled: boolean;
  receipt: Promise<void>;
}

/** Private duplicate-position memory, never now-playing or listening history. */
export function createPodcastReports(deps: {
  progress: {
    patch(
      userId: string,
      episodeId: string,
      patch: { positionMs: number },
    ): Promise<unknown>;
  };
  sessions: Pick<Sessions, 'onSessionsEnded'>;
  notify: Notify;
  state?: Pick<State, 'getTyped'>;
  clock?: QueueClock;
}) {
  const scope = createOperationScope('Podcast reports');
  const clock = deps.clock ?? systemClock;
  const records = new Map<string, LastReport>();
  let cancel: (() => void) | undefined;
  function rearm() {
    cancel?.();
    cancel = undefined;
    if (scope.closed) return;
    let due = Infinity;
    for (const row of records.values()) {
      if (row.settled) due = Math.min(due, row.expires);
    }
    if (due === Infinity) return;
    cancel = clock.schedule(
      expire,
      Math.min(2 ** 31 - 1, Math.max(1, due - clock.now())),
    );
  }
  function expire() {
    for (const [key, row] of records) {
      if (row.settled && row.expires <= clock.now()) records.delete(key);
    }
    rearm();
  }
  function retire(userId: string) {
    for (const [key, row] of records) {
      if (row.userId === userId) records.delete(key);
    }
    rearm();
  }
  const stopSessions = deps.sessions.onSessionsEnded(({ userId }) =>
    retire(userId)
  );
  const stopUsers = deps.notify.subscribe((types, keys) => {
    if (types.includes('users')) {
      for (const id of keys?.users ?? []) retire(id);
    }
  });
  function report(input: PodcastReport) {
    return scope.run(async () => {
      if (input.ignoreScrobble) return;
      const at = clock.now();
      expire();
      const key = JSON.stringify([input.userId, input.client, input.episodeId]);
      const previous = records.get(key);
      const receipt = previous?.positionMs === input.positionMs
        ? undefined
        : Promise.withResolvers<void>();
      const row: LastReport = receipt
        ? {
          userId: input.userId,
          positionMs: input.positionMs,
          expires: Infinity,
          settled: false,
          receipt: receipt.promise,
        }
        : previous!;
      // Admission precedes ALL suspension, including configuration reads.
      // Retirement can remove this marker; accepted work never puts it back.
      if (receipt) {
        records.set(key, row);
        void receipt.promise.catch(() => {});
      }
      try {
        // Reserve the shared progress lane before expiry-policy I/O: a newer
        // native or app write must stay newer even when configuration is slow.
        if (receipt && input.state !== 'starting') {
          await deps.progress.patch(input.userId, input.episodeId, {
            positionMs: input.positionMs,
          });
        }
        const graceKey = input.state === 'paused' || input.state === 'stopped'
          ? 'playback.pausedSessionMinutes'
          : 'playback.sessionGraceMinutes';
        const grace = deps.state
          ? Number(await deps.state.getTyped(graceKey)) * 60000
          : 30 * 60000;
        const remaining =
          input.state === 'playing' || input.state === 'starting'
            ? Math.max(0, (input.durationMs ?? 0) - input.positionMs) /
              input.playbackRate
            : 0;
        row.expires = at + remaining + grace;
        if (!receipt) return await row.receipt;
        row.settled = true;
        receipt.resolve();
      } catch (error) {
        if (receipt) {
          if (records.get(key) === row) records.delete(key);
          receipt.reject(error);
        }
        throw error;
      } finally {
        rearm();
      }
    });
  }
  function clear() {
    records.clear();
  }
  return {
    report,
    close() {
      stopSessions();
      stopUsers();
      cancel?.();
      clear();
      return scope.close().then(clear);
    },
  };
}

export type PodcastReports = ReturnType<typeof createPodcastReports>;
