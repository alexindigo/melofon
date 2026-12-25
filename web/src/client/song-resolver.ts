import type { SongBatch } from '../protocol/catalog.ts';
import { hasFeature } from '../protocol/capabilities.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { Server, Song } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { ArtworkCache } from './artwork-cache.ts';
import { catalogUrl } from './catalog-query.ts';

type Admission = ReturnType<ArtworkCache['capture']>;
const cacheSize = 256;

function positiveLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function missingSong(): ApiError {
  return new ApiError(404, { code: 'not_found', message: 'Song not found' });
}

// Cancel just this reader; the other readers still own the shared lookup.
function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    function abort() {
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
    if (signal.aborted) abort();
  });
}

export function createSongResolver(ports: {
  api: ApiClient;
  artwork: ArtworkCache;
  server(): Server | null;
  resolve(song: Song, url: string, admission: Admission): Song;
}) {
  const { api } = ports;
  type Pending = PromiseWithResolvers<Song | null>;

  function createScope() {
    return {
      generation: api.generation,
      controller: new AbortController(),
      cache: new Map<string, Song | null>(),
      pending: new Map<string, Pending>(),
      queued: [] as string[],
      flushTimer: undefined as ReturnType<typeof setTimeout> | undefined,
      reducedLimit: Infinity,
    };
  }

  let scope = createScope();
  type Scope = typeof scope;

  function invalidate(): void {
    const old = scope;
    scope = createScope();
    clearTimeout(old.flushTimer);
    old.controller.abort();
    for (const entry of old.pending.values()) {
      entry.reject(old.controller.signal.reason);
    }
    old.pending.clear();
    old.cache.clear();
  }

  function check(at: Scope): void {
    if (scope === at && at.generation !== api.generation) invalidate();
    at.controller.signal.throwIfAborted();
  }

  function publish(at: Scope, id: string, song: Song | null): void {
    at.cache.set(id, song);
    if (at.cache.size > cacheSize) {
      at.cache.delete(at.cache.keys().next().value!);
    }
    at.pending.get(id)?.resolve(song);
    at.pending.delete(id);
  }

  function fail(at: Scope, id: string, error: unknown): void {
    at.pending.get(id)?.reject(error);
    at.pending.delete(id);
  }

  async function detail(at: Scope, id: string): Promise<void> {
    const signal = at.controller.signal;
    const admission = ports.artwork.capture(signal);
    try {
      const { data, url } = await api.request<ApiResponse<'GET /songs/{id}'>>(
        `/songs/${encodeURIComponent(id)}`,
        { signal },
      );
      check(at);
      publish(at, id, ports.resolve(data.song, url, admission));
    } catch (error) {
      fail(at, id, error);
    }
  }

  function chunks(at: Scope, ids: string[], limit: number): void {
    for (let i = 0; i < ids.length; i += limit) {
      void batch(at, ids.slice(i, i + limit));
    }
  }

  async function batch(at: Scope, ids: string[]): Promise<void> {
    const signal = at.controller.signal;
    const admission = ports.artwork.capture(signal);
    try {
      check(at);
      const { data, url } = await api.request<
        Extract<ApiResponse<'GET /songs'>, SongBatch>
      >(
        catalogUrl('/songs', { ids: ids.join(',') }),
        { signal },
      );
      check(at);
      const songs = new Map(data.songs.map((song) => [song.id, song]));
      const missing = new Set(data.missingIds);
      for (const id of ids) {
        const song = songs.get(id);
        if (song) publish(at, id, ports.resolve(song, url, admission));
        else if (missing.has(id)) publish(at, id, null);
        else fail(at, id, new Error('Incomplete song batch response'));
      }
    } catch (error) {
      // A live server setting can shrink after discovery. Only split and
      // retry a chunk that was explicitly rejected for exceeding the limit.
      const limit = error instanceof ApiError && error.status === 400 &&
          error.code === 'invalid_field' && error.details?.field === 'ids'
        ? error.details.limit
        : null;
      if (
        !signal.aborted && at.generation === api.generation &&
        positiveLimit(limit) && limit < ids.length
      ) {
        at.reducedLimit = Math.min(at.reducedLimit, limit);
        chunks(at, ids, at.reducedLimit);
      } else {
        for (const id of ids) fail(at, id, error);
      }
    }
  }

  function flush(at: Scope): void {
    if (scope === at && at.generation !== api.generation) invalidate();
    if (at.controller.signal.aborted) return;
    const ids = at.queued;
    at.queued = [];
    at.flushTimer = undefined;
    const advertised = ports.server()?.songsBatchMaxIds;
    chunks(
      at,
      ids,
      Math.min(positiveLimit(advertised) ? advertised : 200, at.reducedLimit),
    );
  }

  async function read(id: string, signal?: AbortSignal): Promise<Song> {
    signal?.throwIfAborted();
    if (scope.generation !== api.generation) invalidate();
    const at = scope;
    let value = at.cache.get(id);
    if (value === undefined) {
      let entry = at.pending.get(id);
      if (!entry) {
        entry = Promise.withResolvers<Song | null>();
        at.pending.set(id, entry);
        if (
          id && !id.includes(',') && hasFeature(ports.server(), 'songs-batch')
        ) {
          at.queued.push(id);
          // IntersectionObserver callbacks for separate rows can have a
          // microtask checkpoint between them; gather the whole delivery.
          at.flushTimer ??= setTimeout(() => flush(at), 0);
        } else {
          void detail(at, id);
        }
      }
      value =
        await (signal ? untilAbort(entry.promise, signal) : entry.promise);
    }
    check(at);
    signal?.throwIfAborted();
    if (!value) throw missingSong();
    return value;
  }

  return { read, invalidate };
}
