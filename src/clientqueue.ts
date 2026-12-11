// app.clientQueue: the client's saved queue, separate from server playback.
import type { Store } from './store/index.ts';
import type { PlayQueueRow } from './store/clientqueue.ts';
export type { PlayQueueRow } from './store/clientqueue.ts';

export interface ClientQueue {
  get(username: string): Promise<PlayQueueRow | null>;
  getByUserId(id: string): Promise<PlayQueueRow | null>;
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
    queue: Parameters<ClientQueue['save']>[1],
  ): Promise<void>;
}

export function createClientQueue(store: Store): ClientQueue {
  return store.clientQueue;
}
