import type { WaitClock } from '../../src/song-wait.ts';

/** Time which passes only when a test says so. */
export function handClock() {
  const running = new Set<{ at: number; callback: () => void }>();
  let time = 0;
  const clock: WaitClock = {
    now: () => time,
    set(callback, delayMs) {
      const timer = { at: time + delayMs, callback };
      running.add(timer);
      return { cancel: () => void running.delete(timer) };
    },
  };
  return {
    clock,
    running: () => running.size,
    pass(ms: number) {
      time += ms;
      for (const timer of [...running]) {
        if (timer.at > time) continue;
        running.delete(timer);
        timer.callback();
      }
    },
  };
}
