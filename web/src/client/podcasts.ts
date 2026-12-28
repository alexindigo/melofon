import { hasFeature } from '../protocol/capabilities.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type {
  Episode,
  Me,
  Podcast,
  PodcastProgress,
  Server,
} from '../protocol/types.ts';
import { absoluteHttpUrl, resolveMediaUrl } from '../protocol/urls.ts';
import { resolveArtwork } from './catalog-query.ts';
import {
  type CatalogPage,
  collectionPage,
  type CollectionPorts,
  createCollectionReads,
  createRead,
} from './collection-reads.ts';
import { createState } from './state.ts';

const path = '/podcasts';
const channel = (id: string) => `${path}/${encodeURIComponent(id)}`;

export function resolveEpisode(episode: Episode, url: string): Episode {
  const resolved = resolveArtwork(episode, url);
  return resolved.streamUrl
    ? { ...resolved, streamUrl: resolveMediaUrl(url, resolved.streamUrl).href }
    : resolved;
}

export function podcastFeedUrl(value: string): string {
  const url = absoluteHttpUrl(value);
  if (!url) {
    throw new Error(
      'Enter an absolute HTTP or HTTPS feed URL without credentials.',
    );
  }
  url.hash = '';
  return url.href;
}

export function createPodcasts(
  ports: CollectionPorts & {
    account(): Me | null;
    server(): Server | null;
    onProgress?(id: string, progress: PodcastProgress | null): void;
  },
) {
  const { api } = ports;
  const pages = new Set<ReturnType<typeof makePage>>();
  const details = new Set<
    { id: string; generation: number; read: ReturnType<typeof makeDetail> }
  >();
  const progress = new Map<string, PodcastProgress>();
  interface PointRead {
    controller: AbortController;
    generation: number;
    dirty: boolean;
    promise: Promise<Episode>;
  }
  const points = new Map<string, PointRead>();
  const leases = new Map<string, Set<object>>();
  let lifetime = new AbortController();
  function canProgress() {
    return !!ports.account() && hasFeature(ports.server(), 'podcast-progress');
  }
  const reads = createCollectionReads(
    ports,
    (changes) =>
      !!changes.podcasts || !!changes['podcast-episodes'] ||
      !!changes.libraries?.aspects.includes('catalog'),
  );
  const canWrite = () =>
    !!ports.account() && hasFeature(ports.server(), 'podcasts-write');
  function canPlay() {
    return hasFeature(ports.server(), 'podcast-episode-stream') &&
      hasFeature(ports.server(), 'queue-episodes');
  }
  function canPlayEpisode(episode: Pick<Episode, 'streamUrl'>) {
    return canPlay() && (!!episode.streamUrl || canWrite());
  }

  function observeProgress(id: string, value: PodcastProgress | null) {
    if (canProgress()) ports.onProgress?.(id, value);
  }
  function reconcileEpisode(episode: Episode): Episode {
    if (!canProgress()) return episode;
    observeProgress(episode.id, episode.progress ?? null);
    const previous = progress.get(episode.id);
    const next = episode.progress;
    if (next && (!previous || next.changedAtMs >= previous.changedAtMs)) {
      progress.set(episode.id, next);
      return episode;
    }
    return previous ? { ...episode, progress: previous } : episode;
  }
  function reconcilePage(page: CatalogPage<Episode>): CatalogPage<Episode> {
    return { ...page, items: page.items.map(reconcileEpisode) };
  }
  function makePage() {
    return reads.page<Episode>({ reconcile: reconcilePage });
  }
  function makeDetail() {
    return createRead<Episode>(
      ports.factory ?? createState,
      api,
      () => () => {},
      { reconcile: reconcileEpisode },
    );
  }
  function visible() {
    const ids = new Set<string>();
    for (const page of pages) {
      for (const episode of page.state.data?.items ?? []) ids.add(episode.id);
    }
    for (const detail of details) ids.add(detail.id);
    return ids;
  }
  function prune() {
    const ids = interested();
    for (const [id, operation] of points) {
      if (!ids.has(id)) {
        points.delete(id);
        operation.controller.abort();
      }
    }
    for (const id of progress.keys()) {
      if (!ids.has(id)) progress.delete(id);
    }
  }
  function interested() {
    return new Set([...visible(), ...leases.keys()]);
  }
  function publishProgress(id: string, value: PodcastProgress) {
    if (!canProgress()) return;
    observeProgress(id, value);
    const cached = progress.get(id);
    if (cached && cached.changedAtMs > value.changedAtMs) return;
    progress.set(id, value);
    function merge(episode: Episode) {
      if (episode.id !== id) return episode;
      return reconcileEpisode({ ...episode, progress: value });
    }
    for (const page of pages) {
      page.updateData((data) => ({ ...data, items: data.items.map(merge) }));
    }
    for (const detail of details) {
      if (detail.id === id) detail.read.updateData(merge);
    }
  }
  async function readEpisode(id: string, signal: AbortSignal) {
    const { data, url } = await api.request<
      ApiResponse<'GET /podcast-episodes/{id}'>
    >(`/podcast-episodes/${encodeURIComponent(id)}`, { signal });
    return resolveEpisode(data.episode, url);
  }
  async function episode(id: string, signal: AbortSignal) {
    const at = lifetime;
    const generation = api.generation;
    const row = await readEpisode(id, signal);
    signal.throwIfAborted();
    if (at !== lifetime || generation !== api.generation) {
      throw new DOMException('Session changed', 'AbortError');
    }
    observeProgress(row.id, row.progress ?? null);
    return row;
  }
  function point(id: string, invalidate = false): Promise<Episode> {
    const existing = points.get(id);
    if (existing) {
      if (invalidate) existing.dirty = true;
      return existing.promise;
    }
    const operation: PointRead = {
      controller: new AbortController(),
      generation: api.generation,
      dirty: false,
      promise: Promise.resolve(null as unknown as Episode),
    };
    points.set(id, operation);
    function applies() {
      return points.get(id) === operation &&
        !operation.controller.signal.aborted &&
        operation.generation === api.generation && canProgress();
    }
    async function run() {
      try {
        for (;;) {
          operation.dirty = false;
          // Publication belongs after the dirty fence, not the raw HTTP read.
          const row = await readEpisode(id, operation.controller.signal);
          if (!applies()) {
            throw new DOMException('Session changed', 'AbortError');
          }
          if (operation.dirty) continue;
          if (row.progress) publishProgress(id, row.progress);
          return reconcileEpisode(row);
        }
      } finally {
        if (points.get(id) === operation) points.delete(id);
      }
    }
    operation.promise = run();
    return operation.promise;
  }
  async function revalidateEpisode(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!canProgress()) {
      throw new Error('Podcast management is unavailable.');
    }
    const lease = {};
    const consumers = leases.get(id) ?? new Set<object>();
    consumers.add(lease);
    leases.set(id, consumers);
    const combined = AbortSignal.any([signal, lifetime.signal]);
    const aborted = Promise.withResolvers<never>();
    function onAbort() {
      release();
      aborted.reject(combined.reason);
    }
    function release() {
      consumers.delete(lease);
      if (leases.get(id) === consumers && !consumers.size) leases.delete(id);
      prune();
    }
    combined.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([point(id), aborted.promise]);
    } finally {
      combined.removeEventListener('abort', onAbort);
      release();
    }
  }
  function refreshProgress(ids: readonly string[] | '*') {
    if (!canProgress()) return;
    for (const id of interested()) {
      if (ids === '*' || ids.includes(id)) {
        // Background failure retains the rendered page; next event retries.
        void point(id, true).catch(() => {});
      }
    }
  }
  ports.events.onChanged((changes) => {
    const change = changes['podcast-progress'];
    if (change) refreshProgress(change.ids);
  });
  ports.events.onReconnect(() => refreshProgress('*'));

  function loadedEpisode(id: string): Episode | undefined {
    const page = [...pages].flatMap((page) => page.state.data?.items ?? [])
      .find((episode) => episode.id === id);
    if (page) return page;
    for (const detail of details) {
      if (
        detail.id === id && detail.generation === api.generation &&
        !detail.read.state.error && detail.read.state.data
      ) return detail.read.state.data;
    }
  }

  function openEpisode(id: string) {
    const read = makeDetail();
    const consumer = { id, generation: api.generation, read };
    details.add(consumer);
    const seed = loadedEpisode(id);
    if (canProgress()) {
      void read.start(() => seed ? Promise.resolve(seed) : point(id));
    }
    return {
      ...read,
      get state() {
        return read.state;
      },
      dispose() {
        details.delete(consumer);
        read.dispose();
        prune();
      },
    };
  }

  function open() {
    const list = reads.resource<Podcast[]>();
    void list.start(async (signal) => {
      const { data, url } = await api.request<ApiResponse<'GET /podcasts'>>(
        path,
        { signal },
      );
      return data.podcasts.map((podcast) => resolveArtwork(podcast, url));
    });
    return list;
  }

  function openChannel(id: string) {
    const detail = reads.resource<Podcast>();
    const episodes = makePage();
    pages.add(episodes);
    const unsubscribe = episodes.subscribeData(prune);
    const endpoint = channel(id);
    void detail.start(async (signal) => {
      const { data, url } = await api.request<
        ApiResponse<'GET /podcasts/{id}'>
      >(endpoint, { signal });
      return resolveArtwork(data.podcast, url);
    });
    void episodes.start(collectionPage<
      'GET /podcasts/{id}/episodes',
      'episodes',
      Episode
    >(
      api,
      `${endpoint}/episodes`,
      'episodes',
      resolveEpisode,
    ));
    return {
      detail,
      episodes,
      dispose() {
        pages.delete(episodes);
        unsubscribe();
        detail.dispose();
        episodes.dispose();
        prune();
      },
    };
  }

  async function write<T>(
    endpoint: string,
    method: 'POST' | 'DELETE',
    signal: AbortSignal,
    body?: { feedUrl: string },
    reconcile = true,
  ): Promise<T> {
    if (!canWrite()) throw new Error('Podcast management is unavailable.');
    const generation = api.generation;
    const check = () => {
      signal.throwIfAborted();
      if (api.generation !== generation) {
        throw new DOMException('Session changed', 'AbortError');
      }
    };
    const { data } = await api.request<T>(endpoint, {
      method,
      signal,
      body,
      priority: 'interactive',
    });
    check();
    if (reconcile) await reads.refresh();
    check();
    return data;
  }

  async function subscribe(
    value: string,
    signal: AbortSignal,
  ): Promise<Podcast> {
    const { podcast } = await write<ApiResponse<'POST /podcasts'>>(
      path,
      'POST',
      signal,
      {
        feedUrl: podcastFeedUrl(value),
      },
    );
    return podcast;
  }

  function refresh(id: string | null, signal: AbortSignal): Promise<void> {
    // The 202 is acceptance, not completion. WebSocket changes drive the read.
    return write<void>(
      `${id === null ? path : channel(id)}/refresh`,
      'POST',
      signal,
      undefined,
      false,
    );
  }

  return {
    open,
    openChannel,
    canWrite,
    canPlay,
    canPlayEpisode,
    canProgress,
    openEpisode,
    publishProgress,
    episode,
    revalidateEpisode,
    subscribe,
    refresh,
    reset() {
      lifetime.abort();
      lifetime = new AbortController();
      for (const operation of points.values()) operation.controller.abort();
      points.clear();
      leases.clear();
      progress.clear();
      reads.reset();
      for (const detail of details) detail.read.clear();
      details.clear();
    },
    remove: (id: string, signal: AbortSignal) =>
      write<void>(channel(id), 'DELETE', signal),
    download: (id: string, queue: boolean, signal: AbortSignal) =>
      write<void>(
        `/podcast-episodes/${encodeURIComponent(id)}/download`,
        queue ? 'POST' : 'DELETE',
        signal,
      ),
  };
}

export type Podcasts = ReturnType<typeof createPodcasts>;

export function episodePlaybackStatus(
  status: Episode['status'],
  pending = false,
) {
  return pending
    ? { label: 'Downloading, then playing', action: 'Cancel download' }
    : episodeStatus(status);
}

export function episodeStatus(status: Episode['status']) {
  switch (status) {
    case 'new':
      return { label: 'New', action: 'Download' } as const;
    case 'downloading':
      return { label: 'Downloading', action: 'Cancel download' } as const;
    case 'completed':
      return { label: 'Downloaded', action: 'Remove download' } as const;
    case 'error':
      return { label: 'Download failed', action: 'Retry download' } as const;
    case 'deleted':
      return { label: 'Download removed', action: 'Download' } as const;
    case 'skipped':
      return { label: 'Skipped', action: 'Download' } as const;
  }
}
