import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { SavedQueueSnapshot } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';

export interface SavedOccurrence {
  id: string;
  songId: string;
}
export interface SavedSelection {
  entries: SavedOccurrence[];
  currentIndex: number;
  positionMs: number;
}

interface SavedState extends SavedSelection {
  version: number | null;
  loading: boolean;
  writing: boolean;
  error: unknown;
  conflicted: boolean;
}

const empty: SavedState = {
  entries: [],
  currentIndex: 0,
  positionMs: 0,
  version: null,
  loading: false,
  writing: false,
  error: null,
  conflicted: false,
};

export function createSavedQueue(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  factory?: StateFactory;
}) {
  const { api, events } = ports;
  const store = (ports.factory ?? createState)(empty);
  let lifetime: AbortController | undefined;
  let generation: number | undefined;
  let nextId = 0;
  let read: Promise<void> | undefined;
  let pending: Promise<'applied' | 'conflict' | undefined> | undefined;
  let invalidated = false;

  function occurrence(songId: string): SavedOccurrence {
    return { id: `saved-${++nextId}`, songId };
  }

  function current(at = lifetime): boolean {
    return !!at && at === lifetime && generation === api.generation;
  }

  function apply(reply: SavedQueueSnapshot, known: SavedOccurrence[]) {
    const ids = reply.queue?.songIds ?? [];
    // The API identifies occurrences by index only; preserve keys for our own
    // edits and position-only reads, never guess keys after a foreign reorder.
    const entries = known.length === ids.length &&
        known.every((entry, i) => entry.songId === ids[i])
      ? known
      : ids.map(occurrence);
    store.update({
      version: reply.version,
      entries,
      currentIndex: reply.queue?.currentIndex ?? 0,
      positionMs: reply.queue?.positionMs ?? 0,
      error: null,
    });
  }

  function reset() {
    lifetime?.abort();
    lifetime = undefined;
    pending = read = undefined;
    invalidated = false;
    store.update(empty);
  }

  function refresh(): Promise<void> {
    const at = lifetime;
    if (!current(at)) return Promise.resolve();
    if (pending || read) {
      invalidated = true;
      return read ?? pending!.then(() => {});
    }
    return read = load(at!);
  }

  async function load(at: AbortController) {
    do {
      invalidated = false;
      store.update({ loading: store.state.version === null });
      try {
        const { data } = await api.request<ApiResponse<'GET /me/queue'>>(
          '/me/queue',
          { signal: at.signal },
        );
        if (current(at) && data.version >= (store.state.version ?? 0)) {
          apply(data, store.state.entries);
        }
      } catch (error) {
        if (current(at)) store.update({ error });
      }
    } while (current(at) && invalidated);
    if (current(at)) {
      read = undefined;
      store.update({ loading: false });
    }
  }

  function start(): Promise<void> {
    if (current()) return read ?? Promise.resolve();
    reset();
    lifetime = new AbortController();
    generation = api.generation;
    return refresh();
  }

  function write(
    next: SavedSelection,
    keepalive = false,
  ): Promise<'applied' | 'conflict' | undefined> {
    const { version } = store.state;
    const at = lifetime;
    if (!current(at) || version === null || pending || read) {
      return Promise.resolve(undefined);
    }
    return pending = save(next, version, at!, keepalive);
  }

  async function save(
    next: SavedSelection,
    version: number,
    at: AbortController,
    keepalive: boolean,
  ) {
    store.update({ writing: true, conflicted: false, error: null });
    let conflict = false;
    try {
      const { data } = await api.request<ApiResponse<'PUT /me/queue'>>(
        '/me/queue',
        {
          method: 'PUT',
          priority: 'interactive',
          signal: at.signal,
          keepalive,
          body: {
            songIds: next.entries.map((entry) => entry.songId),
            currentIndex: next.currentIndex,
            positionMs: Math.max(0, Math.round(next.positionMs)),
            expectedVersion: version,
          },
        },
      );
      if (current(at)) {
        apply(data, next.entries);
        return 'applied' as const;
      }
    } catch (error) {
      if (!current(at)) return;
      conflict = error instanceof ApiError && error.code === 'queue_conflict';
      store.update({ conflicted: conflict, error: conflict ? null : error });
      if (!conflict) throw error;
    } finally {
      if (current(at)) {
        pending = undefined;
        if (invalidated || conflict) await refresh();
        if (current(at) && !pending) store.update({ writing: false });
      }
    }
    if (conflict && current(at)) return 'conflict' as const;
  }

  const unsubscribe = events.onChanged((changes) => {
    if (changes['saved-queue']) void refresh().catch(() => {});
  });
  const disconnect = events.onReconnect(() => void refresh().catch(() => {}));
  return {
    get state() {
      return store.state;
    },
    subscribeKey: store.subscribeKey,
    start,
    reset,
    refresh,
    occurrence,
    write,
    get busy() {
      return !!(pending || read);
    },
    async idle() {
      while (pending || read) await (pending ?? read)?.catch(() => {});
    },
    dispose() {
      reset();
      unsubscribe();
      disconnect();
    },
  };
}
