// Tells once when a song which is due cannot start, and once how that ended.
// It only observes: nobody awaits it, and no playback decision reads it.

/** What is missing: its open file, its first audio, or an output taking that. */
export type SongNeed = 'open' | 'read' | 'first_sound';

export interface WaitClock {
  now(): number;
  set(callback: () => void, delayMs: number): { cancel(): void };
}
export const systemWaitClock: WaitClock = {
  now: () => performance.now(),
  set(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return { cancel: () => clearTimeout(timer) };
  },
};

export interface SongWaitObserver {
  clock?: WaitClock;
  waiting(facts: { song: string; waitingFor: SongNeed; waitMs: number }): void;
  over(
    facts: { song: string; outcome: 'started' | 'failed'; waitMs: number },
  ): void;
}

const TELL_AFTER_MS = 5000;

interface Wait<Source> {
  song: string;
  after?: Source;
  need: SongNeed;
  since: number;
  timer?: { cancel(): void };
  told: boolean;
}

/** One reader's songs, from their choice to their first sound. */
export function createSongWaits<Source extends { signal: AbortSignal }>(
  { clock = systemWaitClock, waiting, over }: SongWaitObserver,
) {
  const waits = new Map<Source, Wait<Source>>();
  const ends = new WeakMap<Source, number>();
  let closed = false;
  const begin = (wait: Wait<Source>, since: number) => {
    const waited = () => Math.round(clock.now() - since);
    wait.since = since;
    wait.timer = clock.set(() => {
      wait.told = true;
      waiting({ song: wait.song, waitingFor: wait.need, waitMs: waited() });
    }, since + TELL_AFTER_MS - clock.now());
  };
  const finish = (source: Source, outcome?: 'started' | 'failed') => {
    const wait = waits.get(source);
    if (!wait) return;
    waits.delete(source);
    wait.timer?.cancel();
    if (!outcome || !wait.told) return;
    const waitMs = Math.round(clock.now() - wait.since);
    over({ song: wait.song, outcome, waitMs });
  };
  return {
    /** A chosen song: due now, or when the one before it is over. */
    expect(source: Source, song: string, after?: Source) {
      if (closed || source.signal.aborted) return;
      const now = clock.now();
      const wait: Wait<Source> = {
        song,
        after,
        need: 'open',
        since: now,
        told: false,
      };
      waits.set(source, wait);
      source.signal.addEventListener('abort', () => finish(source), {
        once: true,
      });
      const due = after ? ends.get(after) : now;
      if (due !== undefined) begin(wait, Math.max(due, now));
    },
    needs(source: Source, need: SongNeed) {
      const wait = waits.get(source);
      if (wait) wait.need = need;
    },
    /** This song is over, once the silence which fills it up has passed. */
    ended(source: Source, silenceMs = 0) {
      const end = clock.now() + silenceMs;
      ends.set(source, end);
      for (const wait of waits.values()) {
        if (wait.after === source) begin(wait, end);
      }
    },
    started: (source: Source) => finish(source, 'started'),
    failed: (source: Source) => finish(source, 'failed'),
    outputFailed() {
      for (const source of [...waits.keys()]) finish(source, 'failed');
    },
    close() {
      closed = true;
      for (const source of [...waits.keys()]) finish(source);
    },
  };
}
