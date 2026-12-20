import { assert, assertEquals } from '@std/assert';
import type {
  ApiClient,
  ApiOptions,
  ApiReply,
} from '../../web/src/client/api.ts';
import type { EventBus, Invalidations } from '../../web/src/client/events.ts';
import type { PlayerDetails } from '../../web/src/protocol/types.ts';

export function playbackFixture() {
  const calls: {
    path: string;
    options: ApiOptions;
    reply(value: unknown, headers?: HeadersInit): void;
    reject(error: unknown): void;
  }[] = [];
  const changed = new Set<(changes: Invalidations) => void>();
  const reconnected = new Set<() => void>();
  let generation = 0;
  const api: ApiClient = {
    get generation() {
      return generation;
    },
    advanceGeneration() {
      return ++generation;
    },
    request<T>(path: string, options: ApiOptions = {}) {
      const { promise, resolve, reject } = Promise.withResolvers<ApiReply<T>>();
      calls.push({
        path,
        options,
        reject,
        reply(value, headers) {
          resolve({
            data: value as T,
            headers: new Headers(headers),
            url: `http://melofon.home/music/api/v1${path}`,
          });
        },
      });
      return promise;
    },
  };
  const events: Pick<EventBus, 'onChanged' | 'onReconnect'> = {
    onChanged(listener) {
      changed.add(listener);
      return () => changed.delete(listener);
    },
    onReconnect(listener) {
      reconnected.add(listener);
      return () => reconnected.delete(listener);
    },
  };
  function take(path: string, method = 'GET') {
    const request = calls.shift();
    assert(request, `Missing ${method} ${path}`);
    assertEquals([request.options.method ?? 'GET', request.path], [
      method,
      path,
    ]);
    return request;
  }
  return {
    api,
    events,
    take,
    calls,
    change: (changes: Invalidations) =>
      changed.forEach((listener) => listener(changes)),
    reconnect: () => reconnected.forEach((listener) => listener()),
  };
}

export function settled(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

export function testPlayer(
  overrides: Partial<PlayerDetails> = {},
): PlayerDetails {
  return {
    id: 'home',
    name: 'Home',
    isDefault: true,
    state: 'paused',
    current: null,
    queueVersion: 1,
    repeat: 'off',
    isConsumeEnabled: false,
    isShuffleEnabled: false,
    shuffleMethod: 'melofon',
    crossfadeMs: 0,
    volume: 50,
    positionMs: 10,
    positionAtMs: 0,
    durationMs: 0,
    capabilities: { isLive: false, isSeekable: false },
    speakers: [],
    ...overrides,
  };
}
