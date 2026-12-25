import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import type { SavedQueueSnapshot } from './types.ts';

export function savedQueue(
  { queue, version }: SavedQueueSnapshot,
): Sent<wire.SavedQueueSnapshot> {
  return {
    version,
    queue: queue === null ? null : {
      songIds: queue.trackIds,
      currentIndex: queue.currentIndex,
      positionMs: queue.positionMs,
      positionAtMs: queue.changedAtMs,
      updatedAtMs: queue.changedAtMs,
      changedBy: queue.changedBy,
    },
  };
}
