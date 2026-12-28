import type { ApiClient } from './api.ts';
import type { CollectionPage, IndexEntry } from '../protocol/catalog.ts';
import type { RoutesReadAs } from '../protocol/responses.ts';
import { catalogUrl } from './catalog-query.ts';
import type { EventBus, Invalidations } from './events.ts';
import { createRefreshSettlement } from './refresh-settlement.ts';
import { createState, type StateFactory } from './state.ts';

export interface CatalogPage<T> {
  items: T[];
  offset: number;
  total: number;
  index?: IndexEntry[] | null;
  version?: number;
}

export type PageReader<T> = (
  offset: number,
  signal: AbortSignal,
) => Promise<CatalogPage<T>>;
type Reader<T> = (signal: AbortSignal) => Promise<T>;
export type Refresh = () => Promise<void> | undefined;
type Watcher = (
  read: Refresh,
  reset: () => void,
) => () => void;

interface ReadOptions<T> {
  keepErrorOnInvalidation?: boolean;
  reconcile?(data: T): T;
}

export function createRead<T>(
  factory: StateFactory,
  api: ApiClient,
  watch: Watcher,
  options: ReadOptions<T> = {},
) {
  const empty = { data: null as T | null, busy: false, error: null as unknown };
  const store = factory(empty);
  const settlement = createRefreshSettlement();
  let pending: AbortController | undefined;
  let retry: Reader<T> | undefined;

  function cancel(): void {
    pending?.abort();
    pending = undefined;
    settlement.settle();
    store.update(empty);
  }

  async function run(read: Reader<T>, keepError = false): Promise<void> {
    pending?.abort();
    const request = pending = new AbortController();
    const generation = api.generation;
    function current(): boolean {
      return pending === request && generation === api.generation;
    }
    // An invalidation may revalidate the last result without changing which
    // actions it offers. A manual retry still clears the error immediately.
    store.update(keepError ? { busy: true } : { error: null, busy: true });
    try {
      const data = await read(request.signal);
      if (current()) {
        store.update({ data: options.reconcile?.(data) ?? data, error: null });
      }
    } catch (error) {
      if (current()) store.update({ error });
    } finally {
      if (current()) {
        pending = undefined;
        settlement.settle();
        store.update({ busy: false });
      }
    }
  }

  function start(read: Reader<T>): Promise<void> {
    cancel();
    retry = read;
    return run(read);
  }

  function repeat(keepError: boolean): Promise<void> | undefined {
    if (!retry) return;
    const done = settlement.wait();
    void run(retry, keepError);
    return done;
  }

  function refresh(): Promise<void> | undefined {
    return repeat(false);
  }

  function revalidate(): Promise<void> | undefined {
    return repeat(options.keepErrorOnInvalidation ?? false);
  }

  function clear(): void {
    retry = undefined;
    cancel();
  }

  const unwatch = watch(revalidate, clear);
  function dispose(): void {
    unwatch();
    clear();
  }

  function updateData(update: (data: T) => T): void {
    const data = store.state.data;
    if (data !== null) store.update({ data: update(data) });
  }

  return {
    get state() {
      return store.state;
    },
    start,
    run,
    refresh,
    clear,
    dispose,
    updateData,
    subscribeData: (listener: (data: T | null) => void) =>
      store.subscribeKey('data', listener),
  };
}

export function createPager<T>(
  factory: StateFactory,
  api: ApiClient,
  watch: Watcher,
  options: ReadOptions<CatalogPage<T>> = {},
) {
  const read = createRead<CatalogPage<T>>(factory, api, watch, options);
  let source: PageReader<T> | undefined;
  let startOffset = 0;
  let loaded = 0;

  async function window(signal: AbortSignal): Promise<CatalogPage<T>> {
    const fetchPage = source!;
    const from = startOffset;
    let page = await fetchPage(from, signal);
    const items = [...page.items];
    while (
      items.length < loaded && page.items.length &&
      from + items.length < page.total
    ) {
      signal.throwIfAborted();
      const next = await fetchPage(from + items.length, signal);
      // Keep only rows from the same snapshot, including during a refresh.
      if (next.version !== page.version) break;
      page = next;
      for (const item of page.items) items.push(item);
    }
    signal.throwIfAborted();
    loaded = items.length;
    return { ...page, items, offset: from };
  }

  function start(reader: PageReader<T>, offset = 0): Promise<void> {
    source = reader;
    startOffset = offset;
    loaded = 0;
    return read.start(window);
  }

  function jump(offset: number): Promise<void> | undefined {
    if (source) return start(source, offset);
  }

  function more(): Promise<void> | undefined {
    const { data, busy } = read.state;
    if (
      !data || busy || !source || data.offset + data.items.length >= data.total
    ) return;
    const fetchPage = source;
    return read.run(async function append(signal) {
      const next = await fetchPage(data.offset + data.items.length, signal);
      signal.throwIfAborted();
      if (next.version !== data.version) return await window(signal);
      const items = [...data.items, ...next.items];
      loaded = items.length;
      return { ...next, offset: data.offset, items };
    });
  }

  return {
    get state() {
      return read.state;
    },
    start,
    jump,
    more,
    refresh: read.refresh,
    dispose: read.dispose,
    updateData: read.updateData,
    subscribeData: read.subscribeData,
  };
}

export interface CollectionPorts {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  factory?: StateFactory;
}

export function createCollectionReads(
  { api, events, factory = createState }: CollectionPorts,
  changed: (events: Invalidations) => boolean,
) {
  const watchers = new Map<Refresh, () => void>();
  function watch(read: Refresh, reset: () => void) {
    watchers.set(read, reset);
    return () => watchers.delete(read);
  }
  async function refresh(): Promise<void> {
    await Promise.all([...watchers.keys()].map((read) => read()));
  }
  const unwatch = events.onChanged((events) => {
    if (changed(events)) void refresh();
  });
  const unlisten = events.onReconnect(() => void refresh());
  function reset(): void {
    for (const clear of watchers.values()) clear();
  }
  return {
    page: <T>(options?: ReadOptions<CatalogPage<T>>) =>
      createPager<T>(factory, api, watch, options),
    resource: <T>(options?: ReadOptions<T>) =>
      createRead<T>(factory, api, watch, options),
    refresh,
    reset,
    dispose() {
      reset();
      unwatch();
      unlisten();
      watchers.clear();
    },
  };
}

export function collectionPage<
  _Route extends RoutesReadAs<CollectionPage<K, T>>,
  K extends string,
  T,
>(
  api: ApiClient,
  path: string,
  key: K,
  resolve: (item: T, url: string) => T,
): PageReader<T> {
  return async (offset, signal) => {
    const { data, url } = await api.request<CollectionPage<K, T>>(
      catalogUrl(path, { offset }),
      { signal },
    );
    return {
      items: data[key].map((item) => resolve(item, url)),
      offset: data.offset,
      total: data.total,
    };
  };
}

export async function collectPages<T>(
  read: PageReader<T>,
  signal: AbortSignal,
  consistent: (page: CatalogPage<T>) => boolean,
): Promise<T[]> {
  const items: T[] = [];
  let total: number | undefined;
  for (;;) {
    signal.throwIfAborted();
    const page = await read(items.length, signal);
    signal.throwIfAborted();
    total ??= page.total;
    if (
      page.offset !== items.length || total !== page.total ||
      items.length + page.items.length > total ||
      (!page.items.length && items.length < total) || !consistent(page)
    ) throw new Error('The list changed while reading. Try again.');
    for (const item of page.items) items.push(item);
    if (items.length === total) return items;
  }
}
