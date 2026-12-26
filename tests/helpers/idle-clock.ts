import type { createDeadline } from '../../src/body-idle.ts';

/** Deadlines which expire only when a test says so. */
export function idleClock() {
  const running = new Map<symbol, () => void>();
  const lengths: number[] = [];
  let started = 0;
  const reached: { count: number; resolve: () => void }[] = [];
  const deadline: typeof createDeadline = (ms, expire) => {
    const id = Symbol();
    lengths.push(ms);
    return {
      start() {
        if (running.has(id)) return;
        started++;
        running.set(id, expire);
        for (const { count, resolve } of reached) {
          if (started >= count) resolve();
        }
      },
      stop() {
        running.delete(id);
      },
    };
  };
  return {
    deadline,
    lengths,
    /** How many waits have begun afresh. */
    started: () => started,
    /** Resolves once that many waits have begun, so the client was asked again. */
    waits(count: number): Promise<void> {
      if (started >= count) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      reached.push({ count, resolve });
      return promise;
    },
    running: () => running.size,
    expire() {
      const due = [...running.values()];
      running.clear();
      for (const expire of due) expire();
    },
  };
}
