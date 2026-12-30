import type { Queries } from './engine.ts';

/** Tells whoever works off a list that something was put on it. */
export function createAnnouncer() {
  const listeners = new Set<() => void>();
  return {
    /** Once the caller's slot is committed, never for a rolled-back one. */
    announce(q: Queries): void {
      q.afterCommit(() => {
        for (const listener of [...listeners]) listener();
      });
    },
    listen(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
