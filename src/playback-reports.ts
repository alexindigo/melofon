// Household app reports and aggregate now-playing. Engines supply live server
// rows; this owner alone subscribes to sessions and schedules report expiry.
import type { Library } from './library.ts';
import type {
  NowPlaying,
  PlaybackReport,
  SessionPlaybackReport,
} from './nowplaying.ts';
import type { Sessions } from './sessions.ts';
import type { Notify } from './notify.ts';
import type { State } from './state.ts';
import { type Log, scopedLog } from './logging.ts';
import { catalogMedia, type QueueMedia } from './queue-source.ts';
import { createOperationScope } from './operations.ts';
import { type QueueClock, systemClock } from './lookups/queue.ts';

export interface ReportPlaying {
  username: string;
  client: string;
  trackId: string;
  /** Only the current stream's stop can clear its report. */
  streamId: string;
  positionMs?: number;
}

interface NowPlayingFacts {
  positionMs: number | null;
  positionAtMs: number | null;
  startedAtMs: number | null;
  reportedAtMs: number;
  state: 'starting' | 'playing' | 'paused';
  playbackRate: number;
}

export type NowPlayingViewRow =
  & NowPlayingFacts
  & QueueMedia
  & (
    | {
      kind: 'app';
      userId: string;
      username: string;
      client: string;
      appPlayerId: number;
    }
    | {
      kind: 'server';
      entryId: number;
      playerId: number;
      playerName: string;
      label: string;
      stoppedAtBookmark?: true;
      /** External commands replace attribution; internal transitions retain it. */
      commander: { id: string; username: string } | null;
      /** Selected targets, not evidence of audible output. */
      speakers: { id: string; name: string }[];
    }
  );

export type ServerNowPlayingRow = Extract<
  NowPlayingViewRow,
  { kind: 'server' }
>;

export interface PlaybackReports {
  reportPlaying(report: ReportPlaying): Promise<void>;
  reportStopped(opts: { streamId: string }): Promise<void>;
  reportPlayback(report: PlaybackReport): Promise<boolean>;
  reportSessionPlayback(report: SessionPlaybackReport): Promise<boolean>;
  nowPlayingView(): Promise<NowPlayingViewRow[]>;
  expireReports(): Promise<boolean>;
  startReportExpiry(state: State): Promise<void>;
  close(): Promise<void>;
}

export function createPlaybackReports(deps: {
  nowPlaying: NowPlaying;
  library: Pick<Library, 'getSong'>;
  /** One current row per engine, supplied by composition, never a cached view. */
  serverRows(): readonly ServerNowPlayingRow[];
  sessions?: Pick<Sessions, 'onSessionsEnded'>;
  notify?: Notify;
  log?: Log;
  clock?: QueueClock;
}): PlaybackReports {
  const { nowPlaying, library } = deps;
  const clock = deps.clock ?? systemClock;
  const log = deps.log ?? scopedLog('playback');
  const invalidate = () => deps.notify?.emit(['nowPlaying'], undefined, 'all');
  const operations = createOperationScope('Playback reports');
  let expiryStarted = false;
  let cancelExpiry: (() => void) | undefined;
  let expiryWork: Promise<boolean> | undefined;
  // Queued session cleanup and timer cycles already have an admitted parent.
  // They may finish their sweep during close without reopening public intake.
  const sweep = (owned: boolean): Promise<boolean> => {
    if (expiryWork) return expiryWork;
    const work = async () => {
      try {
        const changed = await nowPlaying.expire();
        if (changed) invalidate();
        await rearm();
        return changed;
      } catch (error) {
        // Session cleanup and explicit sweeps no longer have a polling tick
        // behind them. Retain a retry even when the old deadline is far away.
        if (expiryStarted) arm(1000);
        throw error;
      } finally {
        expiryWork = undefined;
      }
    };
    return expiryWork = owned ? operations.run(work) : work();
  };
  const expireReports = () =>
    operations.closed ? Promise.resolve(false) : sweep(true);
  // Revoke follows any sweep already in flight. Only committed removal emits.
  let sessionCleanup = Promise.resolve();
  const unsubscribeSessions = deps.sessions?.onSessionsEnded(() => {
    if (operations.closed) return;
    const previous = sessionCleanup;
    sessionCleanup = operations.run(async () => {
      try {
        await previous;
        await expiryWork;
        await sweep(false);
      } catch (error) {
        log.event('playback_expiry_failed', { error });
      }
    });
  });
  const hourMs = 3600000;
  let expiryState: State | undefined;
  let unsubscribeSettings: (() => void) | undefined;
  let planning: Promise<void> | undefined;
  let invalidated = false;
  function arm(delayMs: number) {
    if (operations.closed) return;
    cancelExpiry?.();
    cancelExpiry = clock.schedule(() => {
      cancelExpiry = undefined;
      void expireReports().catch((error) => {
        log.event('playback_expiry_failed', { error });
        if (!operations.closed) arm(1000);
      });
    }, delayMs);
  }
  async function planExpiry() {
    try {
      do {
        invalidated = false;
        const intervalMs =
          Number(await expiryState!.getTyped('playback.sessionSweepSeconds')) *
          1000;
        if (operations.closed) return;
        const due = await nowPlaying.nextExpiry();
        if (operations.closed) return;
        if (!invalidated) {
          // Round the SQL deadline up by less than the allowed lateness.
          // An absolute boundary cannot drift later on repeated invalidations.
          arm(
            due === null ? hourMs : Math.min(
              hourMs,
              Math.max(
                1,
                Math.ceil(due / intervalMs) * intervalMs - clock.now(),
              ),
            ),
          );
        }
      } while (invalidated && !operations.closed);
    } catch (error) {
      log.event('playback_expiry_failed', { error });
      arm(1000);
    } finally {
      planning = undefined;
    }
  }
  function rearm(): Promise<void> {
    if (!expiryStarted || operations.closed) return Promise.resolve();
    invalidated = true;
    cancelExpiry?.();
    cancelExpiry = undefined;
    return planning ??= operations.run(planExpiry);
  }
  const unsubscribeCatalog = deps.notify?.subscribe((types) => {
    // Account deletion already removed its rows and emitted nowPlaying.
    // Catalog publication can change a legacy row's duration-based deadline.
    if (types.some((type) => ['library', 'database', 'users'].includes(type))) {
      void rearm();
    }
  });
  return {
    expireReports,
    startReportExpiry: (state) =>
      operations.run(async () => {
        if (expiryStarted) return;
        expiryStarted = true;
        expiryState = state;
        state.declare('playback.sessionSweepSeconds', {
          type: 'number',
          minimum: 0.01,
          maximum: 3600,
          default: 1,
          description:
            'Maximum seconds late to remove an expired client playback report',
        });
        unsubscribeSettings = state.onChange?.((key) => {
          if (
            [
              'playback.sessionGraceMinutes',
              'playback.pausedSessionMinutes',
              'playback.sessionSweepSeconds',
            ].includes(key)
          ) void rearm();
        });
        try {
          await sweep(false);
        } catch (error) {
          log.event('playback_expiry_failed', { error });
          arm(1000);
        }
      }),
    reportPlaying: (report) =>
      operations.run(async () => {
        // Queue before an abort can queue its clear, retaining stream ordering.
        await nowPlaying.set(
          report.username,
          report.client,
          report.trackId,
          report.streamId,
          report.positionMs,
        );
        invalidate();
        await rearm();
      }),
    reportStopped: ({ streamId }) =>
      operations.run(async () => {
        if (await nowPlaying.clearByStreamId(streamId)) invalidate();
        await rearm();
      }),
    reportPlayback: (report) =>
      operations.run(async ({ signal }) => {
        const song = await library.getSong(report.trackId);
        signal.throwIfAborted();
        const changed = await nowPlaying.report(report, song?.durationMs);
        if (changed) invalidate();
        if (changed) await rearm();
        return changed;
      }),
    reportSessionPlayback: (report) =>
      operations.run(async ({ signal }) => {
        const song = await library.getSong(report.trackId);
        signal.throwIfAborted();
        const changed = await nowPlaying.reportSession(
          report,
          song?.durationMs,
        );
        if (changed) invalidate();
        if (changed) await rearm();
        return changed;
      }),
    nowPlayingView: () =>
      operations.run(async ({ signal }) => {
        const out: NowPlayingViewRow[] = [...deps.serverRows()];
        for (const row of await nowPlaying.list()) {
          signal.throwIfAborted();
          const song = await library.getSong(row.trackId);
          signal.throwIfAborted();
          if (song === null) continue;
          out.push({
            kind: 'app',
            userId: row.userId,
            username: row.username,
            client: row.client,
            ...catalogMedia(song),
            positionMs: row.positionMs,
            positionAtMs: row.positionAtMs,
            startedAtMs: row.startedAtMs,
            reportedAtMs: row.reportedAtMs,
            state: row.state,
            playbackRate: row.playbackRate,
            appPlayerId: row.playerId,
          });
        }
        return out;
      }),
    close() {
      const alreadyClosed = operations.closed;
      const settled = operations.close();
      // Unsubscribing and clearing timers are synchronous; all accepted work,
      // including queued session cleanup and settings reads, is in the scope.
      if (!alreadyClosed) {
        unsubscribeSessions?.();
        unsubscribeSettings?.();
        unsubscribeCatalog?.();
        cancelExpiry?.();
      }
      return settled;
    },
  };
}
