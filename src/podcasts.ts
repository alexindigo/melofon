import type { Store } from './store/index.ts';
import { type ReadArtworkSource, readDirect } from './artwork-sources.ts';
import type { State } from './state.ts';
import {
  type CoreNetworkAuthority,
  createNetwork,
  type LookupNetwork,
} from './lookups/net.ts';
import { parsePodcastFeed } from './podcast-feed.ts';
import { scopedLog } from './logging.ts';
import { createMedia, type Media } from './media.ts';
import { createPodcastFiles } from './podcast-files.ts';
import { imageHeader } from './image-header.ts';
import { declareImageDownload, imageExtension } from './images.ts';
import type { PodcastEpisode } from './store/podcasts.ts';
import type { PageWindow } from './store/paging.ts';
import type { Notify } from './notify.ts';

export interface PodcastClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

class PodcastFeedUrlError extends Error {
  override name = 'PodcastFeedUrlError';
  readonly code = 'invalid_feed_url';
}

export function podcastFeedUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new PodcastFeedUrlError(error.message);
  }
  if (
    !['http:', 'https:'].includes(url.protocol) || url.username || url.password
  ) throw new PodcastFeedUrlError('Feed must be an absolute http or https URL');
  url.hash = '';
  return url.href;
}

const podcastMediaTypes = new Map([
  ['mp3', 'audio/mpeg'],
  ['m4a', 'audio/mp4'],
  ['aac', 'audio/aac'],
  ['ogg', 'audio/ogg'],
  ['opus', 'audio/opus'],
  ['flac', 'audio/flac'],
  ['wav', 'audio/wav'],
  ['mp4', 'video/mp4'],
  ['webm', 'audio/webm'],
]);

function mediaSuffix(path: string) {
  return path.split('.').pop()?.toLowerCase() ?? '';
}

function enclosureFormat(contentType: string | null, url: string) {
  const type = contentType?.split(';')[0].trim().toLowerCase();
  for (const [suffix, contentType] of podcastMediaTypes) {
    if (contentType === type) return { suffix, contentType };
  }
  const suffix = mediaSuffix(new URL(url).pathname);
  const fallbackType = podcastMediaTypes.get(suffix);
  return fallbackType
    ? { suffix, contentType: fallbackType }
    : { suffix: 'bin', contentType: null };
}

/** File sources accept the released alias without relaxing native resources. */
export function podcastEpisodeId(id: string): string | null {
  const episodeId = id.startsWith('stream-episode-') ? id.slice(7) : id;
  return episodeId.startsWith('episode-') && episodeId.length > 8
    ? episodeId
    : null;
}

export async function createPodcasts(
  options: {
    store: Store;
    state: State;
    dataDir: string;
    media?: Pick<Media, 'probe'>;
    network?: LookupNetwork;
    clock?: PodcastClock;
    notify?: Notify;
    /** Interrupts the reconciliation that creation waits for. */
    stopping?: AbortSignal;
  },
) {
  const { store, state } = options;
  const log = scopedLog('podcasts');
  const network = options.network ?? createNetwork({ state });
  const media = options.media ?? createMedia();
  const files = createPodcastFiles(options.dataDir);
  const clock: PodcastClock = options.clock ?? {
    now: Date.now,
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer as number),
  };
  state.declare('podcasts.refreshHours', {
    type: 'number',
    default: 24,
    minimum: 0.001,
    maximum: 8760,
  });
  state.declare('podcasts.maxFeedMegabytes', {
    type: 'number',
    default: 10,
    minimum: 0.001,
    maximum: 200,
  });
  state.declare('podcasts.requestTimeoutSeconds', {
    type: 'number',
    description:
      'Seconds allowed for a whole feed or image request, or for an episode download to start',
    default: 60,
    minimum: 0.001,
    maximum: 600,
  });
  state.declare('podcasts.requestsPerMinute', {
    type: 'number',
    default: 60,
    minimum: 1,
    maximum: 600000,
  });
  for (
    const [name, value] of Object.entries({
      autoDownloadNewest: 1,
      keepEpisodes: 0,
    })
  ) {
    state.declare(`podcasts.${name}`, {
      type: 'integer',
      default: value,
      minimum: 0,
    });
  }
  state.declare('podcasts.maxEpisodeMegabytes', {
    type: 'number',
    default: 1024,
    minimum: 0.001,
  });
  declareImageDownload(state);
  const shutdown = new AbortController();
  let closed = false;
  let timer: unknown;
  let tail: Promise<unknown> = Promise.resolve();
  let worker: Promise<void> | undefined;
  let wake = false;
  let active:
    | { episode: PodcastEpisode; controller: AbortController }
    | undefined;
  const scheduledError = (error: unknown) => {
    if (!closed) log.event('podcast_failed', { error });
  };
  const numeric = async (key: string) =>
    Number(await state.getTyped(`podcasts.${key}`));
  const interval = async () => await numeric('refreshHours') * 3600000;
  const authority = async (
    feedUrl: string,
    signal = shutdown.signal,
  ): Promise<CoreNetworkAuthority> => ({
    caller: 'core.podcasts',
    hosts: (url) => ['http:', 'https:'].includes(url.protocol),
    trustedHosts: [new URL(feedUrl).hostname],
    ratePerMinute: await numeric('requestsPerMinute'),
    signal,
  });
  const timeoutMs = async () => await numeric('requestTimeoutSeconds') * 1000;
  function changed(channelId: string, episodeIds: string[] = []) {
    options.notify?.emit(['library'], {
      podcasts: [channelId],
      ...(episodeIds.length ? { episodes: episodeIds } : {}),
    }, 'all');
  }
  async function queue(id: string) {
    const before = await store.podcasts.episode(id);
    const row = await store.podcasts.queue(id);
    if (row && before?.status !== 'downloading') {
      changed(row.channelId, [row.id]);
    }
    return row;
  }
  function hasAsset(
    row: PodcastEpisode,
  ): row is PodcastEpisode & { filePath: string } {
    return row.status !== 'deleted' && row.filePath !== null;
  }
  function view(row: PodcastEpisode): PodcastEpisode & { streamId?: string } {
    if (!hasAsset(row)) return row;
    return {
      ...row,
      // Released stores have the committed path but no committed media type.
      fileContentType: row.fileContentType ??
        podcastMediaTypes.get(mediaSuffix(row.filePath)) ?? null,
      streamId: row.id,
    };
  }
  // Refresh and deletion share one lifecycle queue. Parsing/I/O never holds a
  // store slot, and deletion cannot race a refresh into resurrecting rows.
  const serial = <T>(
    work: () => Promise<T>,
    settling = false,
  ): Promise<T> => {
    const task = tail.then(() => {
      if (closed && !settling) throw new Error('Podcasts closed');
      return work();
    });
    tail = task.catch(() => {});
    return task;
  };
  async function reconcile(row: PodcastEpisode) {
    try {
      // Read before cleanup: a failed read cannot authorize file retirement.
      const current = await store.podcasts.episode(row.id);
      await files.reconcile(
        row.channelId,
        row.id,
        current && hasAsset(current) ? current.filePath : null,
      );
    } catch (error) {
      log.event('podcast_failed', { error });
    }
  }
  async function reconcileAll() {
    for (const channel of await store.podcasts.channels()) {
      for (const row of await store.podcasts.episodes(channel.id)) {
        await reconcile(row);
      }
    }
  }
  async function keep(channelId: string) {
    const count = await numeric('keepEpisodes');
    if (!count) return;
    const committed = (await store.podcasts.episodes(channelId)).filter(
      hasAsset,
    );
    let remaining = count;
    for (const row of committed) {
      if (remaining > 0) {
        // Only validated files fill the keep window. An I/O error aborts
        // retention before it can discard an older copy on uncertain evidence.
        if (await files.episodePath(channelId, row.id, row.filePath)) {
          remaining--;
        }
        continue;
      }
      if (active?.episode.id === row.id) active.controller.abort();
      await store.podcasts.finish(row.id, { status: 'deleted' });
      changed(channelId, [row.id]);
      await files.deleteEpisode(channelId, row.id, row.filePath);
    }
  }
  function kick() {
    wake = true;
    if (worker || closed) return;
    worker = (async () => {
      while (!closed) {
        wake = false;
        const job = await serial(async () => {
          const row = (await store.podcasts.queued())[0];
          if (!row) return null;
          const controller = new AbortController();
          active = { episode: row, controller };
          return { row, controller };
        });
        if (!job) break;
        const { row, controller } = job;
        const signal = AbortSignal.any([shutdown.signal, controller.signal]);
        try {
          const channel = await store.podcasts.channel(row.channelId);
          if (!channel) throw new Error('Podcast channel no longer exists');
          const temporary = await serial(async () => {
            signal.throwIfAborted();
            const path = await files.path(row.channelId, row.id, 'download');
            await files.cleanup(row.channelId, row.id);
            return path;
          });
          const downloaded = await network.toFile(
            await authority(channel.feedUrl, signal),
            row.enclosureUrl,
            temporary,
            {
              timeoutMs: await timeoutMs(),
              maxBytes: await numeric('maxEpisodeMegabytes') * 1024 * 1024,
            },
          );
          signal.throwIfAborted();
          const probe = await media.probe(temporary);
          if (!probe.hasAudio) {
            throw new Error('Podcast enclosure has no readable audio');
          }
          const { suffix, contentType } = enclosureFormat(
            downloaded.contentType ?? row.contentType,
            row.enclosureUrl,
          );
          await serial(async () => {
            signal.throwIfAborted();
            if (
              (await store.podcasts.episode(row.id))?.status !== 'downloading'
            ) return;
            const path = await files.publicationPath(
              row.channelId,
              row.id,
              suffix,
            );
            await Deno.rename(temporary, path);
            await store.podcasts.finish(row.id, {
              status: 'completed',
              path,
              contentType,
              size: downloaded.size,
              duration: probe.durationMs === null
                ? null
                : probe.durationMs / 1000,
            });
            changed(row.channelId, [row.id]);
            await reconcile(row);
            await keep(row.channelId);
          });
        } catch (error) {
          // Shutdown preserves persistent intent for the next process.
          if (!closed && !controller.signal.aborted) {
            await serial(async () => {
              if (
                (await store.podcasts.episode(row.id))?.status === 'downloading'
              ) {
                await store.podcasts.finish(row.id, {
                  status: 'error',
                  message: error instanceof Error
                    ? error.message
                    : String(error),
                });
                changed(row.channelId, [row.id]);
              } else scheduledError(error);
            });
          }
        } finally {
          await serial(async () => {
            await reconcile(row);
            active = undefined;
          }, true);
        }
      }
    })().catch(scheduledError).finally(() => {
      worker = undefined;
      if (wake && !closed) kick();
    });
  }
  async function refreshImage(id: string) {
    const row = await store.podcasts.channel(id);
    if (!row?.imageUrl) return;
    const maxBytes = Number(await state.getTyped('lookups.imageMaxMegabytes')) *
      1024 * 1024;
    if (
      row.imageSourceUrl === row.imageUrl &&
      await files.image(
        id,
        row.imagePath,
        maxBytes,
        readDirect,
      )
    ) return;
    try {
      const response = await network.fetch(
        await authority(row.feedUrl),
        row.imageUrl,
        {},
        { timeoutMs: await timeoutMs(), maxBytes },
      );
      const type = response.headers.get('content-type')?.split(';')[0].trim()
        .toLowerCase();
      if (!response.ok || !type?.startsWith('image/')) {
        throw new Error('Podcast cover response is not an image');
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const header = imageHeader(bytes);
      if (!header || !header.width || !header.height) {
        throw new Error('Podcast cover bytes are not an image');
      }
      const path = await files.saveImage(
        id,
        bytes,
        imageExtension(header.format),
      );
      await store.podcasts.image(id, path, row.imageUrl);
      changed(id);
    } catch (error) {
      scheduledError(error);
    }
  }
  async function refreshOne(id: string) {
    const channel = await store.podcasts.channel(id);
    if (!channel) return null;
    try {
      const { response, url } = await network.fetchResult(
        await authority(channel.feedUrl),
        channel.feedUrl,
        {},
        {
          timeoutMs: await numeric('requestTimeoutSeconds') * 1000,
          maxBytes: await numeric('maxFeedMegabytes') * 1024 * 1024,
        },
      );
      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} ${response.statusText}`.trim(),
        );
      }
      const feed = parsePodcastFeed(await response.text(), url);
      const saved = await store.podcasts.saveFeed(id, feed, clock.now());
      if (saved) changed(id);
      await refreshImage(id);
      const count = await numeric('autoDownloadNewest');
      // Select the newest window first; do not walk back into old episodes
      // merely because a newer one was already downloaded or deleted.
      for (const row of (await store.podcasts.episodes(id)).slice(0, count)) {
        if (row.status === 'new') await queue(row.id);
      }
      await keep(id);
      kick();
      return await store.podcasts.channel(id);
    } catch (error) {
      if (closed) return null;
      const failed = await store.podcasts.fail(
        id,
        error instanceof Error ? error.message : String(error),
        clock.now(),
      );
      if (failed) changed(id);
      return failed;
    }
  }
  async function schedule() {
    clock.clearTimeout(timer);
    if (closed) return;
    const rows = await store.podcasts.channels();
    if (closed || !rows.length) return;
    const period = await interval();
    const due = Math.min(
      ...rows.map((row) =>
        (row.lastRefreshMs ?? clock.now() - period) + period
      ),
    );
    // Native timers are signed 32-bit; long intervals are scheduled in chunks.
    timer = clock.setTimeout(() => {
      void serial(refreshDue).catch(scheduledError);
    }, Math.min(2147483647, Math.max(0, due - clock.now())));
  }
  async function refreshDue() {
    const period = await interval();
    for (const row of await store.podcasts.channels()) {
      if (closed) break;
      if (
        row.lastRefreshMs === null || row.lastRefreshMs + period <= clock.now()
      ) await refreshOne(row.id);
    }
    await schedule();
  }
  function refresh(id?: string) {
    return serial(async () => {
      const rows = id
        ? [id]
        : (await store.podcasts.channels()).map((row) => row.id);
      for (const key of rows) await refreshOne(key);
      await schedule();
    });
  }
  async function requestRefresh(id?: string) {
    if (id !== undefined && !await store.podcasts.channel(id)) return false;
    // The same lifecycle queue owns manual and scheduled refreshes and drains
    // admitted work on close, even after the HTTP caller has returned.
    void refresh(id).catch(scheduledError);
    return true;
  }
  const unsubscribe = state.onChange((key) => {
    if (key === 'podcasts.refreshHours') {
      void serial(refreshDue).catch(scheduledError);
    }
    if (key === 'podcasts.keepEpisodes') {
      void serial(async () => {
        for (const row of await store.podcasts.channels()) await keep(row.id);
      }).catch(scheduledError);
    }
  });
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      closed = true;
      clock.clearTimeout(timer);
      unsubscribe();
      shutdown.abort(new Error('Podcasts closed'));
      try {
        await tail;
        await worker;
      } finally {
        // In-flight work can finish scheduling after the first timer clear.
        clock.clearTimeout(timer);
      }
    })();
  }
  const cancelStart = () => void close().catch(() => {});
  options.stopping?.addEventListener('abort', cancelStart, { once: true });
  try {
    options.stopping?.throwIfAborted();
    await serial(reconcileAll);
  } catch (error) {
    try {
      await close();
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        'Podcast startup rollback failed',
      );
    }
    throw error;
  } finally {
    options.stopping?.removeEventListener('abort', cancelStart);
  }
  kick();
  /** Lease the committed copy. The caller releases it. */
  async function acquireEpisode(id: string) {
    // Retry only if publication changed the committed pointer while the
    // file owner was arbitrating acquisition against retirement.
    let previousPath: string | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await store.podcasts.episode(id);
      if (!row || !hasAsset(row) || row.filePath === previousPath) return null;
      const lease = await files.acquire(row.channelId, row.id, row.filePath);
      if (lease) return lease;
      previousPath = row.filePath;
    }
    return null;
  }
  return {
    /** Refresh what is due now, and from then on when it becomes due. Nobody
     * waits for the feeds: a host that never answers holds up only podcasts. */
    start() {
      void serial(schedule).catch(scheduledError);
    },
    async addChannel(input: string) {
      const url = podcastFeedUrl(input);
      return await serial(async () => {
        const existing = (await store.podcasts.channels()).some((row) =>
          row.feedUrl === url
        );
        const row = await store.podcasts.add(url);
        if (!existing) changed(row.id);
        const refreshed = await refreshOne(row.id);
        await schedule();
        return refreshed!;
      });
    },
    deleteChannel: (id: string) => {
      if (active?.episode.channelId === id) active.controller.abort();
      return serial(async () => {
        if (!await store.podcasts.channel(id)) return false;
        if (active?.episode.channelId === id) active.controller.abort();
        const episodes = await store.podcasts.episodes(id);
        const deleted = await store.podcasts.delete(id);
        if (deleted) changed(id, episodes.map((row) => row.id));
        await files.deleteChannel(id);
        await schedule();
        return deleted;
      });
    },
    download: (id: string) =>
      serial(async () => {
        const row = await queue(id);
        kick();
        return row ? view(row) : null;
      }),
    deleteEpisode: (id: string) => {
      if (active?.episode.id === id) active.controller.abort();
      return serial(async () => {
        const row = await store.podcasts.episode(id);
        if (!row) return false;
        if (active?.episode.id === id) active.controller.abort();
        if (row.status !== 'deleted') {
          await store.podcasts.finish(id, { status: 'deleted' });
          changed(row.channelId, [id]);
        }
        await files.deleteEpisode(row.channelId, id, row.filePath);
        return true;
      });
    },
    refresh,
    requestRefresh,
    channels: store.podcasts.channels,
    episodes: async (id: string) =>
      (await store.podcasts.episodes(id)).map(view),
    async episodePage(id: string, pageWindow: PageWindow) {
      const page = await store.podcasts.episodePage(id, pageWindow);
      return page && { rows: page.rows.map(view), total: page.total };
    },
    async newest(count: number) {
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new Error('Invalid episode count');
      }
      return (await store.podcasts.newest(count)).map(view);
    },
    episode: async (id: string) => {
      const row = await store.podcasts.episode(id);
      return row ? view(row) : null;
    },
    async fileSource(id: string) {
      const episodeId = podcastEpisodeId(id);
      if (!episodeId) return null;
      const lease = await acquireEpisode(episodeId);
      return lease && { ...lease, isVideo: false };
    },
    acquireEpisode,
    /** Whether a copy can be read now, whatever the latest download's status. */
    async hasEpisodeCopy(id: string) {
      const lease = await acquireEpisode(id);
      await lease?.release();
      return lease !== null;
    },
    /** What a queue shows for an episode; null when it is unknown. */
    async queueFacts(id: string) {
      const row = await store.podcasts.episode(id);
      const channel = row && await store.podcasts.channel(row.channelId);
      return row && {
        channelId: row.channelId,
        title: row.title,
        artistName: channel?.title ?? null,
        durationMs: row.duration === null
          ? null
          : Math.round(row.duration * 1000),
      };
    },
    /** The cover files of these podcasts. Unknown ones have no entry. */
    coverPaths: store.podcasts.coverPaths,
    /** `paths` were read before, for everything on a page. */
    async cover<T>(
      id: string,
      maxBytes: number,
      read: ReadArtworkSource<T>,
      paths?: ReadonlyMap<string, string | null>,
    ) {
      if (!id.startsWith('podcast-')) return 'unknown' as const;
      const path = (paths ?? await store.podcasts.coverPaths([id])).get(id);
      return path === undefined
        ? 'unknown' as const
        : files.image(id, path, maxBytes, read);
    },
    /** Lifecycle/test drain, including the scheduled work already enqueued. */
    idle: async () => {
      for (;;) {
        const current = tail;
        await current;
        await worker;
        if (current === tail && !worker) return;
      }
    },
    close,
  };
}
export type Podcasts = Awaited<ReturnType<typeof createPodcasts>>;
