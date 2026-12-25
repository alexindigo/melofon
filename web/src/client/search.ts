import type { SearchResults } from '../protocol/catalog.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { ApiClient } from './api.ts';
import {
  catalogUrl,
  libraryParam,
  type LibraryScope,
  type QueryParams,
  resolveArtwork,
} from './catalog-query.ts';
import type { Clock } from './events.ts';
import { createRefreshSettlement } from './refresh-settlement.ts';
import type { StateFactory } from './state.ts';

export const searchGroups = ['artists', 'albums', 'songs'] as const;
export type SearchGroup = typeof searchGroups[number];

interface SearchState {
  data: SearchResults | null;
  busy: boolean;
  loading: Partial<Record<SearchGroup, boolean>>;
  error: unknown;
}

const empty: SearchState = {
  data: null,
  busy: false,
  loading: {},
  error: null,
};

function resolveResults(data: SearchResults, url: string): SearchResults {
  return {
    artists: {
      ...data.artists,
      artists: data.artists.artists.map((item) => resolveArtwork(item, url)),
    },
    albums: {
      ...data.albums,
      albums: data.albums.albums.map((item) => resolveArtwork(item, url)),
    },
    songs: {
      ...data.songs,
      songs: data.songs.songs.map((item) => resolveArtwork(item, url)),
    },
  };
}

function appendResults(
  previous: SearchResults,
  next: SearchResults,
  group: SearchGroup,
): SearchResults {
  const offset = loadedCount(previous, group);
  const added = loadedCount(next, group);
  const { total } = next[group];
  if (
    next[group].offset !== offset || offset + added > total ||
    (!added && offset < total)
  ) throw new Error('Search results changed while reading pages.');
  switch (group) {
    case 'artists':
      return {
        ...previous,
        artists: {
          ...next.artists,
          offset: 0,
          artists: [...previous.artists.artists, ...next.artists.artists],
        },
      };
    case 'albums':
      return {
        ...previous,
        albums: {
          ...next.albums,
          offset: 0,
          albums: [...previous.albums.albums, ...next.albums.albums],
        },
      };
    case 'songs':
      return {
        ...previous,
        songs: {
          ...next.songs,
          offset: 0,
          songs: [...previous.songs.songs, ...next.songs.songs],
        },
      };
  }
}

export function loadedCount(data: SearchResults, group: SearchGroup): number {
  switch (group) {
    case 'artists':
      return data.artists.artists.length;
    case 'albums':
      return data.albums.albums.length;
    case 'songs':
      return data.songs.songs.length;
  }
}

function pageParams(
  window: (
    group: SearchGroup,
  ) => { offset: number; limit?: number } | undefined,
): QueryParams {
  const params: QueryParams = {};
  for (const group of searchGroups) {
    const prefix = group.slice(0, -1);
    const page = window(group);
    if (page) params[`${prefix}Offset`] = page.offset;
    const limit = page ? page.limit : 1;
    if (limit !== undefined) params[`${prefix}Limit`] = limit;
  }
  return params;
}

export function createSearch(ports: {
  api: ApiClient;
  factory: StateFactory;
  watch(read: () => Promise<void> | undefined, reset: () => void): () => void;
  clock: Pick<Clock, 'after'>;
}) {
  const store = ports.factory(empty);
  const settlement = createRefreshSettlement();
  const { api } = ports;
  type RequestKey = 'all' | SearchGroup;
  const requests = new Map<RequestKey, AbortController>();
  let cancelTimer: (() => void) | undefined;
  let query = '';
  let libraryId: string | undefined;

  function cancel(): void {
    cancelTimer?.();
    cancelTimer = undefined;
    for (const request of requests.values()) request.abort();
    requests.clear();
  }

  function reset(): void {
    cancel();
    settlement.settle();
    query = '';
    libraryId = undefined;
    store.update(empty);
  }

  async function request(key: RequestKey, params: QueryParams): Promise<void> {
    const read = new AbortController();
    const generation = api.generation;
    requests.set(key, read);
    function current(): boolean {
      return generation === api.generation && requests.get(key) === read;
    }
    const scope = { query, libraryId };
    async function fetchPage(params: QueryParams): Promise<SearchResults> {
      const { data, url } = await api.request<ApiResponse<'GET /search'>>(
        catalogUrl('/search', { ...scope, ...params }),
        { signal: read.signal },
      );
      return resolveResults(data, url);
    }
    try {
      const before = store.state.data;
      let result = await fetchPage(params);
      if (!current()) return;
      if (key === 'all' && before) {
        const initial = result;
        while (true) {
          const groups: SearchGroup[] = [];
          const nextParams = pageParams((group) => {
            const offset = loadedCount(result, group);
            const depth = Math.min(
              loadedCount(before, group),
              result[group].total,
            );
            if (offset >= depth) return;
            groups.push(group);
            return {
              offset,
              limit: Math.min(depth - offset, initial[group].limit),
            };
          });
          if (!groups.length) break;
          const next = await fetchPage(nextParams);
          if (!current()) return;
          for (const group of groups) {
            result = appendResults(result, next, group);
          }
        }
      }
      const previous = store.state.data;
      store.update({
        data: key === 'all' || !previous
          ? result
          : appendResults(previous, result, key),
      });
    } catch (error) {
      if (current()) store.update({ error });
    } finally {
      if (current()) {
        requests.delete(key);
        if (key === 'all') {
          settlement.settle();
          store.update({ busy: false });
        } else {
          store.update({
            loading: { ...store.state.loading, [key]: false },
          });
        }
      }
    }
  }

  function refresh(): Promise<void> | undefined {
    if (!query) return;
    cancel();
    const done = settlement.wait();
    store.update({ busy: true, loading: {}, error: null });
    void request('all', {});
    return done;
  }

  function set(queryText: string, libraries: LibraryScope = []): void {
    const trimmed = queryText.trim();
    const scope = libraryParam(libraries);
    if (query === trimmed && libraryId === scope) return;
    cancel();
    settlement.settle();
    query = trimmed;
    libraryId = scope;
    store.update({ ...empty, busy: !!query });
    if (query) {
      const generation = api.generation;
      cancelTimer = ports.clock.after(250, function debounce() {
        if (generation === api.generation) void refresh();
      });
    }
  }

  function more(group: SearchGroup): Promise<void> | undefined {
    const { data, busy } = store.state;
    if (!data || busy || requests.has(group)) return;
    const offset = loadedCount(data, group);
    if (offset >= data[group].total) return;
    store.update({
      loading: { ...store.state.loading, [group]: true },
      error: null,
    });
    return request(
      group,
      pageParams((name) => name === group ? { offset } : undefined),
    );
  }

  const unwatch = ports.watch(refresh, reset);
  function dispose(): void {
    unwatch();
    reset();
  }

  return {
    get state() {
      return store.state;
    },
    set,
    more,
    refresh,
    dispose,
  };
}
