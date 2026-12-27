import { hasFeature } from '../protocol/capabilities.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { Episode, Me, Podcast, Server } from '../protocol/types.ts';
import { absoluteHttpUrl, resolveMediaUrl } from '../protocol/urls.ts';
import { resolveArtwork } from './catalog-query.ts';
import {
  collectionPage,
  type CollectionPorts,
  createCollectionReads,
} from './collection-reads.ts';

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
  ports: CollectionPorts & { account(): Me | null; server(): Server | null },
) {
  const { api } = ports;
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
    const episodes = reads.page<Episode>();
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
        detail.dispose();
        episodes.dispose();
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
    async episode(id: string, signal: AbortSignal) {
      const { data, url } = await api.request<
        ApiResponse<'GET /podcast-episodes/{id}'>
      >(`/podcast-episodes/${encodeURIComponent(id)}`, { signal });
      return resolveEpisode(data.episode, url);
    },
    subscribe,
    refresh,
    reset: reads.reset,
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
