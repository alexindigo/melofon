import { ApiError } from '../protocol/errors.ts';
import { hasFeature } from '../protocol/capabilities.ts';
import type { EnqueueOptions, MediaReference } from '../protocol/playback.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type {
  Artwork,
  Invalidation,
  PlayerDetails,
  QueueItem,
  QueuePage,
  Server,
  Song,
} from '../protocol/types.ts';
import type { ApiClient, ApiOptions } from './api.ts';
import type { ArtworkCache } from './artwork-cache.ts';
import { resolveArtwork, resolvePlaybackArtwork } from './catalog-query.ts';
import { collectPages } from './collection-reads.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';

export type { EnqueueOptions, MediaReference } from '../protocol/playback.ts';

export function enqueueBody(
  references: readonly MediaReference[],
  options: EnqueueOptions,
  version: number,
) {
  const { where, clear, startPlaying } = options;
  return {
    references: references.map((reference) => ({ ...reference })),
    ...(where === undefined ? {} : { where }),
    ...(clear === undefined ? {} : { clear }),
    ...(startPlaying === undefined ? {} : { startPlaying }),
    ...(clear || (typeof where === 'object' && 'position' in where)
      ? { expectedVersion: version }
      : {}),
  };
}

export function queueRows(page: QueuePage | null): QueueItem[] {
  return page?.items.filter((item) =>
    page.view === 'all' || item.entryId !== page.currentEntryId
  ) ?? [];
}

export function queueLabel(
  player: Pick<PlayerDetails, 'isShuffleEnabled' | 'shuffleMethod'> | null,
): string {
  return player?.isShuffleEnabled && player.shuffleMethod === 'random'
    ? 'Queue'
    : 'Up next';
}

export function queueMovePosition(
  rows: readonly Pick<QueueItem, 'position'>[],
  index: number,
  to: 'up' | 'down' | 'next',
): number | undefined {
  const target = to === 'next' ? 0 : index + (to === 'up' ? -1 : 1);
  return rows[index] && target !== index ? rows[target]?.position : undefined;
}

function sameSnapshot(left: QueuePage, right: QueuePage): boolean {
  return left.version === right.version &&
    left.currentEntryId === right.currentEntryId &&
    left.view === right.view && left.startIndex === right.startIndex &&
    left.total === right.total;
}

function appendPage(before: QueuePage, next: QueuePage): QueuePage | undefined {
  if (
    !sameSnapshot(before, next) || next.offset !== before.items.length ||
    !next.items.length
  ) return;
  return { ...before, items: [...before.items, ...next.items] };
}

function podcastQueueInvalidated(
  change: Invalidation | undefined,
  page: QueuePage | null,
): boolean {
  return !!change && !!page?.items.some((item) => item.kind === 'episode');
}

type QueueView = QueuePage['view'];
interface QueueState {
  page: QueuePage | null;
  loading: boolean;
  writing: boolean;
  dragging: string | null;
  error: unknown;
  conflicted: boolean;
}
const empty: QueueState = {
  page: null,
  loading: false,
  writing: false,
  dragging: null,
  error: null,
  conflicted: false,
};

export function createQueue(ports: {
  api: ApiClient;
  server(): Server | null;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  covers: ArtworkCache;
  readSong(id: string, signal?: AbortSignal): Promise<Song>;
  factory?: StateFactory;
}) {
  const { api, covers } = ports;
  const store = (ports.factory ?? createState)(empty);
  let generation = api.generation;
  let playerId: string | null = null;
  let view: QueueView = 'upNext';
  let selection = 0;
  let read: {
    controller: AbortController;
    depth: number;
    done: Promise<void>;
  } | undefined;

  function path(id: string): string {
    return `/players/${encodeURIComponent(id)}/queue`;
  }

  function getPage(id: string, offset: number, signal: AbortSignal) {
    return api.request<ApiResponse<'GET /players/{id}/queue'>>(
      `${path(id)}?view=${view}&offset=${offset}`,
      { signal },
    );
  }

  function resolvePage({ data, url }: Awaited<ReturnType<typeof getPage>>) {
    return {
      ...data,
      items: data.items.map((item) => resolvePlaybackArtwork(item, url)),
    };
  }

  async function load(append = false, retainedDepth = 0): Promise<void> {
    const id = playerId;
    if (!id || generation !== api.generation) return;
    const before = store.state.page;
    if (append && (!before || before.items.length >= before.total || read)) {
      return;
    }
    const depth = before?.items.length ??
      Math.max(retainedDepth, read?.depth ?? 0);
    read?.controller.abort();
    const { promise, resolve } = Promise.withResolvers<void>();
    const controller = new AbortController();
    const request = read = { controller, depth, done: promise };
    const current = () => read === request && generation === api.generation;
    async function readWindow(depth: number): Promise<QueuePage | undefined> {
      const initial = await getPage(id!, 0, controller.signal);
      if (!current()) return;
      let page = resolvePage(initial);
      if (before && !sameSnapshot(before, page)) {
        store.update({ dragging: null });
      }
      while (page.items.length < Math.min(depth, page.total)) {
        const next = await getPage(
          id!,
          page.items.length,
          controller.signal,
        );
        if (!current()) return;
        const joined = appendPage(page, resolvePage(next));
        if (!joined) return;
        page = joined;
      }
      return page;
    }
    store.update({ loading: true, error: null });
    try {
      if (append && before) {
        const next = await getPage(id, depth, controller.signal);
        if (!current()) return;
        const page = appendPage(before, resolvePage(next));
        if (page) {
          store.update({ page });
          return;
        }
        store.update({ dragging: null });
      }
      let page = await readWindow(depth);
      if (!current()) return;
      if (!page) {
        // Never splice rows across snapshots, even if only playback advanced.
        store.update({ dragging: null });
        page = await readWindow(depth);
        if (!current()) return;
        if (!page) throw new Error('Queue changed while refreshing.');
      }
      store.update(
        before && !sameSnapshot(before, page)
          ? { page, dragging: null }
          : { page },
      );
    } catch (error) {
      if (current()) store.update({ error });
    } finally {
      if (current()) {
        read = undefined;
        store.update({ loading: false });
      }
      resolve();
    }
  }

  function show(
    id: string | null,
    nextView: QueueView = 'upNext',
  ): Promise<void> | undefined {
    if (playerId === id && view === nextView && generation === api.generation) {
      return;
    }
    read?.controller.abort();
    read = undefined;
    selection++;
    generation = api.generation;
    playerId = id;
    view = nextView;
    store.update(empty);
    if (id) return load();
  }

  async function write(suffix: string, options: ApiOptions) {
    if (!playerId || store.state.writing || generation !== api.generation) {
      return;
    }
    const at = selection;
    const current = () => selection === at && generation === api.generation;
    const pending = api.request(`${path(playerId)}${suffix}`, {
      ...options,
      priority: 'interactive',
    });
    store.update({ writing: true, conflicted: false, dragging: null });
    const retainedDepth = store.state.page?.items.length ?? 0;
    let result: 'applied' | 'conflict' | { error: unknown } = 'applied';
    try {
      await pending;
    } catch (error) {
      if (!current()) return;
      if (
        error instanceof ApiError && error.status === 409 &&
        error.code === 'queue_conflict'
      ) {
        result = 'conflict';
        store.update({ conflicted: true, page: null, dragging: null });
      } else result = { error };
    }
    if (!current()) return;
    await load(false, retainedDepth);
    // An invalidation can supersede the write's reread. Settle only after
    // the current read has published its whole window.
    while (current() && read) await read.done;
    if (!current()) return;
    store.update({ writing: false });
    if (typeof result === 'object') throw result.error;
    return result;
  }

  function move(entryId: string, position: number, intent?: 'next') {
    const page = store.state.page;
    if (!page?.items.some((item) => item.entryId === entryId)) return;
    const relative = hasFeature(ports.server(), 'queue-move-relative');
    return write(`/items/${encodeURIComponent(entryId)}`, {
      method: 'PATCH',
      body: relative && intent === 'next' ? { where: 'next' } : {
        position,
        expectedVersion: page.version,
        ...(relative && page.view === 'upNext'
          ? { expectedCurrentEntryId: page.currentEntryId }
          : {}),
      },
    });
  }

  function remove(entryId: string) {
    const { page } = store.state;
    // It may have begun to play since it was shown.
    const condition = page && hasFeature(ports.server(), 'queue-remove-guarded')
      ? `?expectedCurrentEntryId=${page.currentEntryId}`
      : '';
    return write(`/items/${encodeURIComponent(entryId)}${condition}`, {
      method: 'DELETE',
    });
  }

  function clear() {
    const page = store.state.page;
    if (page) {
      return write(`?expectedVersion=${page.version}`, { method: 'DELETE' });
    }
  }

  function insert(
    references: readonly MediaReference[],
    options: EnqueueOptions = {},
  ) {
    const page = store.state.page;
    if (page) {
      return write('/items', {
        method: 'POST',
        body: enqueueBody(references, options, page.version),
      });
    }
  }

  async function copyTargetVersion(
    targetPlayerId: string,
    signal?: AbortSignal,
  ): Promise<number> {
    const { data } = await api.request<
      ApiResponse<'GET /players/{id}/queue'>
    >(
      `${path(targetPlayerId)}?view=all&limit=1`,
      { signal, priority: 'interactive' },
    );
    return data.version;
  }

  function captureSongs(id: string) {
    const at = api.generation;
    return async function readSongs(signal: AbortSignal): Promise<string[]> {
      let snapshot: QueuePage | undefined;
      const items = await collectPages<QueueItem>(
        async (offset, signal) => {
          if (at !== api.generation) {
            throw new DOMException(
              'Session changed',
              'AbortError',
            );
          }
          const { data } = await api.request<
            ApiResponse<'GET /players/{id}/queue'>
          >(
            `${path(id)}?view=all&offset=${offset}`,
            { signal },
          );
          snapshot ??= data;
          if (
            data.view !== 'all' || !sameSnapshot(snapshot, data) ||
            at !== api.generation
          ) {
            throw new Error('The queue changed while reading. Try again.');
          }
          return data;
        },
        signal,
        () => true,
      );
      return items.flatMap(({ reference }) =>
        reference.kind === 'song' ? [reference.id] : []
      );
    };
  }

  function copyAdd(
    targetPlayerId: string,
    options: { where?: 'end' | 'next'; startPlaying?: boolean } = {},
  ) {
    if (targetPlayerId === playerId) return;
    return write('/copy/add', {
      method: 'POST',
      body: { targetPlayerId, ...options },
    });
  }

  function copyReplace(
    targetPlayerId: string,
    expectedVersion: number,
    startPlaying?: boolean,
  ) {
    if (targetPlayerId === playerId) return;
    return write('/copy/replace', {
      method: 'POST',
      body: {
        targetPlayerId,
        expectedVersion,
        ...(startPlaying === undefined ? {} : { startPlaying }),
      },
    });
  }

  function beginDrag(entryId: string): boolean {
    if (
      !store.state.writing &&
      queueRows(store.state.page).some((item) => item.entryId === entryId)
    ) {
      store.update({ dragging: entryId });
      return true;
    }
    return false;
  }

  function cancelDrag(): void {
    store.update({ dragging: null });
  }

  function drop(targetEntryId: string) {
    const { dragging } = store.state;
    const target = queueRows(store.state.page).find((row) =>
      row.entryId === targetEntryId
    );
    cancelDrag();
    if (dragging && target && dragging !== target.entryId) {
      return move(dragging, target.position);
    }
  }

  async function artwork(
    reference: QueueItem['reference'],
    signal?: AbortSignal,
  ): Promise<Artwork | null> {
    if (!('id' in reference) || signal?.aborted) return null;
    const admission = covers.capture(signal);
    const known = covers.known(reference);
    if (known !== undefined) return known;
    if (reference.kind === 'song') {
      try {
        return admission.detail(
          reference,
          (await ports.readSong(reference.id, signal)).artwork,
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    }
    if (reference.kind === 'episode') {
      const { data, url } = await api.request<
        ApiResponse<'GET /podcast-episodes/{id}'>
      >(
        `/podcast-episodes/${encodeURIComponent(reference.id)}`,
        { signal, priority: 'normal' },
      );
      const art = resolveArtwork(data.episode, url).artwork;
      return admission.detail(reference, art);
    }
    const { data, url } = await api.request<
      ApiResponse<'GET /radio-stations/{id}'>
    >(
      `/radio-stations/${encodeURIComponent(reference.id)}`,
      { signal, priority: 'normal' },
    );
    const art = resolveArtwork(data.radioStation, url).artwork;
    return admission.detail(reference, art);
  }

  const unwatch = ports.events.onChanged((changes) => {
    const id = playerId;
    if (
      id &&
      (changes.libraries?.aspects.includes('catalog') ||
        podcastQueueInvalidated(changes.podcasts, store.state.page) ||
        [changes.queue, changes.players].some((event) =>
          event?.ids === '*' || event?.ids.includes(id)
        ))
    ) void load();
  });
  const unlisten = ports.events.onReconnect(() => void load());

  function dispose(): void {
    show(null);
    unwatch();
    unlisten();
  }

  return {
    get state() {
      return store.state;
    },
    show,
    refresh: () => load(),
    more: () => load(true),
    move,
    remove,
    insert,
    clear,
    copyTargetVersion,
    captureSongs,
    copyAdd,
    copyReplace,
    beginDrag,
    cancelDrag,
    drop,
    artwork,
    artworkRevision: covers.revision,
    dispose,
  };
}

export type Queue = ReturnType<typeof createQueue>;
