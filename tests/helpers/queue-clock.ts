import type { QueueClock } from '../../src/lookups/queue.ts';

/** Time passes only when a test says so. It starts ahead of the system clock,
 * with which the store marks new work, so that such work may always run. */
export function queueClock() {
  let now = Date.now() + 3600000;
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    clock: {
      now: () => now,
      schedule(run, delayMs) {
        const timer = { at: now + delayMs, run };
        timers.add(timer);
        return () => {
          timers.delete(timer);
        };
      },
    } satisfies QueueClock,
    /** Milliseconds until each scheduled look. */
    delays: () => [...timers].map((timer) => timer.at - now),
    advance(ms: number) {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(timer);
        timer.run();
      }
    },
  };
}
