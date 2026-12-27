import type { Engine, Queries } from './engine.ts';
import { scopedLog } from '../logging.ts';

/** One accepted, coalescing slot per identity. Never republishes stored rows. */
export function createTouches(
  engine: Engine,
  write: (q: Queries, id: string, now: number) => Promise<void>,
) {
  const waiting = new Map<string, { now: number }>();
  function accept(id: string, now: number): void {
    const pending = waiting.get(id);
    if (pending) {
      pending.now = Math.max(pending.now, now);
      return;
    }
    const next = { now };
    waiting.set(id, next);
    // Enqueue before returning: engine.close drains every accepted touch.
    void engine.exclusive(async function persistTouch(q) {
      let written: number;
      do {
        written = next.now;
        await write(q, id, written);
      } while (next.now > written);
      waiting.delete(id);
    }).catch(function touchFailed(error) {
      if (waiting.get(id) === next) waiting.delete(id);
      scopedLog('db').event('persistence_failed', { error });
    });
  }
  return { accept };
}
