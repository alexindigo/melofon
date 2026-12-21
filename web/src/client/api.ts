import { ApiError, retryAfterSeconds } from '../protocol/errors.ts';
import type { JsonValue } from '../protocol/types.ts';
import { apiUrl } from '../protocol/urls.ts';

export type Priority = 'interactive' | 'normal' | 'background';
export interface ApiOptions {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  priority?: Priority;
  body?: JsonValue | Blob;
  keepalive?: boolean;
  signal?: AbortSignal;
  /** Public sign-in and explicit session probes own their own 401 handling. */
  handleUnauthorized?: boolean;
}

export interface ApiReply<T> {
  data: T;
  url: string;
  headers: Headers;
}

export interface ApiClient {
  readonly generation: number;
  advanceGeneration(): number;
  request<T>(path: string, options?: ApiOptions): Promise<ApiReply<T>>;
}

interface Job {
  readonly generation: number;
  readonly priority: Priority;
  readonly controller: AbortController;
  run(): Promise<void>;
}

const priorities = ['interactive', 'normal', 'background'] as const;
const errorBodyTimeoutMs = 1000;
const cachedCollections = new Set([
  'albums',
  'artists',
  'folders',
  'genres',
  'libraries',
  'podcast-episodes',
  'podcasts',
  'radio-stations',
  'search',
  'songs',
  'statistics',
  'videos',
]);

function isCatalogRead(path: string, method: string): boolean {
  const url = new URL(path.replace(/^\//, ''), 'http://api.invalid/');
  const segments = url.pathname.slice(1).split('/');
  if (method !== 'GET' || !cachedCollections.has(segments[0])) return false;
  const sort = url.searchParams.get('sort');
  if (sort === 'recent' || sort === 'frequent') return false;
  return segments.length <= 2 ||
    (segments.length === 3 && (
      (segments[0] === 'artists' && segments[2] === 'albums') ||
      (segments[0] === 'podcasts' && segments[2] === 'episodes')
    ));
}

async function readErrorBody(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  if (!response.body) return;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), errorBodyTimeoutMs);
  try {
    // Cancel the actual read, not just the wait, so it frees its connection.
    const body = response.body.pipeThrough(new TransformStream(), {
      signal: AbortSignal.any([signal, deadline.signal]),
    });
    return await new Response(body).json();
  } catch {
    // Status and Retry-After are already known even without a valid error body.
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function createApiClient(ports: {
  baseUri: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  onUnauthorized: () => void;
}): ApiClient {
  let generation = 0;
  const queued: Record<Priority, Job[]> = {
    interactive: [],
    normal: [],
    background: [],
  };
  const active = new Set<Job>();

  function drain(): void {
    while (active.size < 6) {
      const priority = priorities.find((kind) =>
        queued[kind].length > 0 &&
        (kind === 'interactive' ||
          [...active].filter((job) => job.priority !== 'interactive').length <
            4)
      );
      if (!priority) return;
      const job = queued[priority].shift()!;
      active.add(job);
      void run(job);
    }
  }

  async function run(job: Job): Promise<void> {
    try {
      await job.run();
    } finally {
      active.delete(job);
      drain();
    }
  }

  function advanceGeneration(): number {
    generation++;
    const stale = new DOMException('Session changed', 'AbortError');
    for (const job of active) {
      if (job.generation < generation) job.controller.abort(stale);
    }
    for (const priority of priorities) {
      for (const job of [...queued[priority]]) {
        if (job.generation < generation) job.controller.abort(stale);
      }
    }
    return generation;
  }

  function request<T>(
    path: string,
    options: ApiOptions = {},
  ): Promise<ApiReply<T>> {
    const startedIn = generation;
    const priority = options.priority ?? 'normal';
    const controller = new AbortController();
    const signal = controller.signal;

    return new Promise<ApiReply<T>>(function schedule(resolve, reject) {
      const job: Job = {
        generation: startedIn,
        priority,
        controller,
        run: send,
      };

      function forwardAbort(): void {
        controller.abort(options.signal?.reason);
      }

      function cleanup(): void {
        signal.removeEventListener('abort', abandon);
        options.signal?.removeEventListener('abort', forwardAbort);
      }

      function abandon(): void {
        const index = queued[priority].indexOf(job);
        if (index !== -1) queued[priority].splice(index, 1);
        cleanup();
        reject(signal.reason);
      }

      async function send(): Promise<void> {
        try {
          signal.throwIfAborted();
          const url = apiUrl(ports.baseUri, path).href;
          const method = options.method ?? 'GET';
          const response = await ports.fetch(url, {
            method,
            credentials: 'same-origin',
            redirect: 'error',
            cache: isCatalogRead(path, method) ? 'no-cache' : 'no-store',
            signal,
            keepalive: options.keepalive,
            ...(options.body instanceof Blob
              ? { body: options.body }
              : options.body === undefined
              ? {}
              : {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(options.body),
              }),
          });
          signal.throwIfAborted();
          if (!response.ok) {
            const body = await readErrorBody(response, signal);
            signal.throwIfAborted();
            const error = new ApiError(
              response.status,
              body,
              retryAfterSeconds(response.headers.get('Retry-After')),
            );
            // Preserve this request's own 401 even if its callback fences the session.
            cleanup();
            reject(error);
            if (error.status === 401 && options.handleUnauthorized !== false) {
              ports.onUnauthorized();
            }
            return;
          }
          const data = response.status === 204 || method === 'HEAD'
            ? undefined
            : await response.json();
          signal.throwIfAborted();
          resolve({
            data: data as T,
            url: response.url || url,
            headers: response.headers,
          });
        } catch (error) {
          reject(error);
        } finally {
          cleanup();
        }
      }

      if (options.signal?.aborted) {
        reject(options.signal.reason);
        return;
      }
      options.signal?.addEventListener('abort', forwardAbort, { once: true });
      signal.addEventListener('abort', abandon, { once: true });
      if (options.keepalive) {
        // Hand unload requests to fetch before returning to the event loop.
        // They still count as active and remain fenced by session generation.
        active.add(job);
        void run(job);
      } else {
        queued[priority].push(job);
        drain();
      }
    });
  }

  return {
    get generation() {
      return generation;
    },
    advanceGeneration,
    request,
  };
}
