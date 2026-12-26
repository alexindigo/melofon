import { createOperationScope } from '../operations.ts';

export interface QueueClock {
  now(): number;
  /** Runs once after the delay. Returns the cancellation. */
  schedule(run: () => void, delayMs: number): () => void;
}

export const systemClock: QueueClock = {
  now: () => Date.now(),
  schedule(run, delayMs) {
    const timer = setTimeout(run, delayMs);
    return () => clearTimeout(timer);
  },
};

/** The longest delay a timer can hold. A later job is looked at again then. */
const LONGEST_DELAY_MS = 2 ** 31 - 1;
/** After the store failed to answer, for example on a full disk. */
const RETRY_MS = 1000;

/** The time until a job is due, as a delay a timer can hold. */
export function timerDelay(dueMs: number, nowMs: number): number {
  return Math.min(Math.max(dueMs - nowMs, 1), LONGEST_DELAY_MS);
}

/** One source's durable jobs, run one at a time in the store's order.
 *
 * Nothing polls. The owner wakes the queue whenever a job may have become
 * claimable: at the start, when work is added and when the source or its
 * settings change. A finished job is followed by the next claim, and one timer
 * waits for the earliest job which may not run yet. */
export function createJobQueue<Job>(options: {
  /** Settles once pending changes of the source are applied. */
  ready: () => Promise<unknown>;
  available: () => boolean;
  claim: (nowMs: number) => Promise<Job | null>;
  /** The earliest time at which a waiting job may run. */
  nextDue: () => Promise<number | null>;
  execute: (job: Job) => Promise<void>;
  failed: (error: unknown) => void;
  clock?: QueueClock;
}) {
  const clock = options.clock ?? systemClock;
  const work = createOperationScope('Lookup queue');
  const open = () => !work.closed && options.available();
  let running = false;
  let woken = false;
  let cancelTimer: (() => void) | undefined;
  const clearTimer = () => {
    cancelTimer?.();
    cancelTimer = undefined;
  };

  /** Runs every job which may run now and returns when to look again. */
  async function drain(): Promise<number | null> {
    for (;;) {
      await options.ready();
      if (!open()) return null;
      const job = await options.claim(clock.now());
      if (!job) return open() ? await options.nextDue() : null;
      await options.execute(job);
    }
  }

  function wake(): void {
    // A claim already under way may have missed what this call announces.
    woken = true;
    if (running) return;
    clearTimer();
    if (!open()) return;
    woken = false;
    running = true;
    void work.run(drain).catch((error) => {
      options.failed(error);
      return clock.now() + RETRY_MS;
    }).then((due) => {
      running = false;
      if (woken) wake();
      else if (due !== null && open()) {
        cancelTimer = clock.schedule(wake, timerDelay(due, clock.now()));
      }
    });
  }

  return {
    wake,
    /** Stops the timer and claims nothing more; settles with a running job. */
    close(): Promise<void> {
      clearTimer();
      return work.close();
    },
  };
}
