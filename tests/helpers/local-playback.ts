import type { Clock } from '../../web/src/client/events.ts';
import type { PlaybackChannel } from '../../web/src/protocol/local-playback.ts';

export function playbackClock(): Clock & { tick(ms: number): void } {
  let now = 1000;
  const timers = new Map<() => void, number>();
  return {
    now: () => now,
    after(ms, callback) {
      timers.set(callback, now + ms);
      return () => {
        timers.delete(callback);
      };
    },
    tick(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1] - b[1])[0];
        if (!next || next[1] > end) break;
        const [callback, time] = next;
        now = time;
        timers.delete(callback);
        callback();
      }
      now = end;
    },
  };
}

export function playbackChannels() {
  const listeners = new Set<(value: unknown) => void>();
  return function open(): PlaybackChannel {
    let listener: ((value: unknown) => void) | undefined;
    return {
      post(value) {
        for (const peer of listeners) {
          if (peer !== listener) {
            queueMicrotask(() => {
              if (listeners.has(peer)) peer(value);
            });
          }
        }
      },
      listen(callback) {
        listener = callback;
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
      close() {
        if (listener) listeners.delete(listener);
      },
    };
  };
}
