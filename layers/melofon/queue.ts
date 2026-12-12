import type { SavedQueueSnapshot } from './types.ts';

export function savedQueue({ queue, version }: SavedQueueSnapshot) {
  return {
    version,
    queue: queue === null ? null : {
      songIds: queue.trackIds,
      currentIndex: queue.currentIndex,
      positionMs: queue.positionMs,
      updatedAtMs: queue.changedAtMs,
      changedBy: queue.changedBy,
    },
  };
}
