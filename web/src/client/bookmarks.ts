import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { Bookmark } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';
import { createCollectionReads } from './collection-reads.ts';

const empty = {
  songId: null as string | null,
  bookmark: null as Bookmark | null,
  loading: false,
  writing: false,
  error: null as unknown,
};

type Selection = {
  id: string;
  generation: number;
  lifetime: AbortController;
  read?: AbortController;
  dirty: boolean;
};

export function createBookmarks(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  factory?: StateFactory;
}) {
  const { api, events } = ports;
  const store = (ports.factory ?? createState)(empty);
  const reads = createCollectionReads(ports, (changes) => !!changes.bookmarks);
  const mutations = new Map<string, Promise<unknown>>();
  let selected: Selection | undefined;

  async function readPage(offset: number, signal: AbortSignal) {
    const { data } = await api.request<ApiResponse<'GET /me/bookmarks'>>(
      `/me/bookmarks?offset=${offset}&limit=50`,
      { signal },
    );
    return { items: data.bookmarks, offset: data.offset, total: data.total };
  }

  function open() {
    const page = reads.page<Bookmark>();
    void page.start(readPage);
    return page;
  }

  /** Now Playing and Settings write through the same per-song lane. */
  async function mutate<T>(
    id: string,
    signal: AbortSignal | undefined,
    request: () => Promise<T>,
  ): Promise<T> {
    const generation = api.generation;
    const key = `${generation}:${id}`;
    function send() {
      if (generation !== api.generation) {
        throw new DOMException('Session changed', 'AbortError');
      }
      signal?.throwIfAborted();
      return request();
    }
    const previous = mutations.get(key);
    const pending = previous ? previous.then(send, send) : send();
    mutations.set(key, pending);
    try {
      return await pending;
    } finally {
      if (mutations.get(key) === pending) mutations.delete(key);
    }
  }

  async function removeSaved(id: string, signal?: AbortSignal): Promise<void> {
    const generation = api.generation;
    try {
      await mutate(
        id,
        signal,
        () =>
          api.request(`/me/bookmarks/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            priority: 'interactive',
            signal,
          }),
      );
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
    if (api.generation !== generation || signal?.aborted) return;
    if (selected?.id === id) {
      store.update({ bookmark: null });
      void refresh();
    }
    await reads.refresh();
  }

  function applies(at: Selection | undefined): at is Selection {
    return !!at && selected === at && at.generation === api.generation;
  }

  async function refresh() {
    const at = selected;
    if (!applies(at)) return;
    if (store.state.writing || at.read) {
      at.dirty = true;
      return;
    }
    const read = at.read = new AbortController();
    store.update({ loading: true, error: null });
    try {
      do {
        at.dirty = false;
        let found: Bookmark | null = null;
        let offset = 0;
        while (applies(at) && !at.dirty) {
          const data = await readPage(offset, read.signal);
          found = data.items.find((entry) => entry.songId === at.id) ??
            null;
          const end = data.offset + data.items.length;
          if (found || end <= offset || end >= data.total) break;
          offset = end;
        }
        if (applies(at) && !at.dirty) store.update({ bookmark: found });
      } while (applies(at) && at.dirty);
    } catch (error) {
      if (applies(at)) store.update({ error });
    } finally {
      at.read = undefined;
      if (applies(at)) {
        store.update({ loading: false });
        if (at.dirty) void refresh();
      }
    }
  }

  function show(id: string | null) {
    if (applies(selected) && selected.id === id) return;
    selected?.lifetime.abort();
    selected?.read?.abort();
    selected = id === null ? undefined : {
      id,
      generation: api.generation,
      lifetime: new AbortController(),
      dirty: false,
    };
    store.update({ ...empty, songId: id });
    return refresh();
  }

  async function write(id: string, positionMs?: number) {
    const at = selected;
    if (
      !applies(at) || at.id !== id || store.state.loading || store.state.writing
    ) return;
    const path = `/me/bookmarks/${encodeURIComponent(id)}`;
    const options = {
      priority: 'interactive',
      signal: at.lifetime.signal,
    } as const;
    store.update({ writing: true, error: null });
    try {
      if (positionMs === undefined) {
        await removeSaved(id, options.signal);
      } else {
        const comment = store.state.bookmark?.comment ?? null;
        const { data } = await mutate(
          id,
          options.signal,
          () =>
            api.request<ApiResponse<'PUT /me/bookmarks/{songId}'>>(path, {
              ...options,
              method: 'PUT',
              body: {
                positionMs: Math.max(0, Math.round(positionMs)),
                comment,
              },
            }),
        );
        if (applies(at)) {
          store.update({ bookmark: data.bookmark });
          void reads.refresh();
        }
      }
    } catch (error) {
      if (!applies(at)) return;
      store.update({ error });
    } finally {
      if (applies(at)) {
        store.update({ writing: false });
        if (at.dirty) void refresh();
      }
    }
  }

  events.onChanged((changes) => {
    const ids = changes.bookmarks?.ids;
    if (selected && (ids === '*' || ids?.includes(selected.id))) void refresh();
  });
  events.onReconnect(() => void refresh());
  return {
    get state() {
      return store.state;
    },
    show,
    open,
    removeSaved,
    reset() {
      reads.reset();
      void show(null);
    },
    refresh,
    save: (id: string, position: number) => write(id, position),
    remove: (id: string) => write(id),
  };
}
