// app.clientQueue: the client's saved queue, separate from server playback.
import type { Store } from './store/index.ts';
import type { PlayQueueRow, SavedQueueSnapshot } from './store/clientqueue.ts';
import type { Notify } from './notify.ts';
export type { PlayQueueRow } from './store/clientqueue.ts';

export interface ClientQueue {
  get(username: string): Promise<PlayQueueRow | null>;
  getByUserId(id: string): Promise<SavedQueueSnapshot>;
  save(
    username: string,
    queue: {
      trackIds: string[];
      currentIndex?: number;
      positionMs?: number;
      changedBy?: string;
    },
  ): Promise<void>;
  saveByUserId(
    id: string,
    queue: Parameters<ClientQueue['save']>[1] & { expectedVersion?: number },
  ): Promise<SavedQueueSnapshot>;
}

export function createClientQueue(store: Store, notify?: Notify): ClientQueue {
  function changed(userId: string) {
    notify?.emit(['savedQueue'], undefined, { userId });
  }
  if (notify) store.clientQueue.onVisibilityChanged(changed);
  return {
    get: store.clientQueue.get,
    getByUserId: store.clientQueue.getByUserId,
    async save(username, queue) {
      changed(await store.clientQueue.save(username, queue));
    },
    async saveByUserId(id, queue) {
      const saved = await store.clientQueue.saveByUserId(id, queue);
      changed(id);
      return saved;
    },
  };
}
