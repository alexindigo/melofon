import {
  type EventCollection,
  eventCollections,
  type HelloFrame,
  type Invalidation,
} from '../protocol/types.ts';
import { wsUrl } from '../protocol/urls.ts';
import { createState, type StateFactory } from './state.ts';

export interface Clock {
  now(): number;
  after(ms: number, callback: () => void): () => void;
}

export interface EventSocket {
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  close(): void;
}

export type Invalidations = Readonly<
  Partial<Record<EventCollection, Invalidation>>
>;

interface EventState {
  hello: HelloFrame | null;
}

const MAX_HEARTBEAT_MS = 25_000;
const knownCollections: ReadonlySet<string> = new Set(eventCollections);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) &&
    value.every((item) => typeof item === 'string');
}

function asHello(frame: Record<string, unknown>): HelloFrame | null {
  const { version, api, heartbeatMs, bootId } = frame;
  if (
    version !== 1 || !object(api) || api.version !== 1 ||
    !strings(api.features) ||
    typeof heartbeatMs !== 'number' || !Number.isSafeInteger(heartbeatMs) ||
    heartbeatMs < 1 ||
    typeof bootId !== 'string'
  ) return null;
  return {
    type: 'hello',
    version,
    api: { version: api.version, features: api.features },
    heartbeatMs,
    bootId,
  };
}

function mergeInvalidation(
  before: Invalidation | undefined,
  next: unknown,
): Invalidation | undefined {
  if (
    !object(next) || !strings(next.aspects) ||
    (next.ids !== '*' && !strings(next.ids))
  ) return before;
  const ids = before?.ids === '*' || next.ids === '*'
    ? '*'
    : [...new Set([...(before?.ids ?? []), ...next.ids])];
  return {
    ids,
    aspects: [...new Set([...(before?.aspects ?? []), ...next.aspects])],
  };
}

export function createEventBus(ports: {
  baseUri: string;
  createSocket: (url: string) => EventSocket;
  clock: Clock;
  isVisible: () => boolean;
  onVisibilityChange: (listener: () => void) => () => void;
  probeMe: (
    signal: AbortSignal,
  ) => Promise<'signed-in' | 'unauthorized' | 'unavailable'>;
  onUnauthorized: () => void;
  factory?: StateFactory;
}) {
  const store = (ports.factory ?? createState)<EventState>({ hello: null });
  const listeners = new Set<(changes: Invalidations) => void>();
  const reconnectListeners = new Set<(bootChanged?: boolean) => void>();
  let pending: Partial<Record<EventCollection, Invalidation>> = {};
  let socket: EventSocket | undefined;
  let active = false;
  let lastBootId: string | undefined;
  let retryMs = 1000;
  let heartbeatMs = MAX_HEARTBEAT_MS;
  let unlisten: (() => void) | undefined;
  let cancelWatchdog: (() => void) | undefined;
  let cancelRetry: (() => void) | undefined;
  let cancelFlush: (() => void) | undefined;
  let probe: AbortController | undefined;

  function onChanged(listener: (changes: Invalidations) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function onReconnect(listener: (bootChanged?: boolean) => void): () => void {
    reconnectListeners.add(listener);
    return () => reconnectListeners.delete(listener);
  }

  function start(): void {
    if (active) return;
    active = true;
    unlisten = ports.onVisibilityChange(resetWatchdog);
    connect();
  }

  function stop(): void {
    active = false;
    lastBootId = undefined;
    retryMs = 1000;
    unlisten?.();
    unlisten = undefined;
    cancelRetry?.();
    cancelRetry = undefined;
    probe?.abort();
    probe = undefined;
    releaseSocket();
  }

  function unauthorized(): void {
    stop();
    ports.onUnauthorized();
  }

  function releaseSocket(): void {
    const old = socket;
    socket = undefined;
    cancelWatchdog?.();
    cancelWatchdog = undefined;
    cancelFlush?.();
    cancelFlush = undefined;
    pending = {};
    if (old) {
      old.onmessage = null;
      old.onclose = null;
      old.close();
    }
    store.update({ hello: null });
  }

  function scheduleRetry(): void {
    if (!active || cancelRetry) return;
    cancelRetry = ports.clock.after(retryMs, connect);
    retryMs = Math.min(retryMs * 2, 30_000);
  }

  async function probeHandshake(): Promise<void> {
    if (probe) return;
    const attempt = probe = new AbortController();
    const result = await ports.probeMe(attempt.signal).catch(() =>
      'unavailable'
    );
    if (probe !== attempt) return;
    probe = undefined;
    if (active && result === 'unauthorized') unauthorized();
  }

  function connect(): void {
    cancelRetry = undefined;
    if (!active || socket) return;
    heartbeatMs = MAX_HEARTBEAT_MS;
    try {
      const current = socket = ports.createSocket(
        wsUrl(ports.baseUri, '/events').href,
      );
      current.onmessage = function onMessage(event): void {
        if (socket === current) receive(event.data);
      };
      current.onclose = function onClose(event): void {
        if (socket !== current) return;
        if (event.code === 4401) return unauthorized();
        disconnected();
      };
      resetWatchdog();
    } catch {
      disconnected();
    }
  }

  function disconnected(): void {
    const hadHello = Boolean(store.state.hello);
    releaseSocket();
    if (!active) return;
    if (!hadHello) void probeHandshake();
    scheduleRetry();
  }

  function resetWatchdog(): void {
    cancelWatchdog?.();
    cancelWatchdog = socket && ports.isVisible()
      ? ports.clock.after(heartbeatMs * 3, watchSocket)
      : undefined;
  }

  function watchSocket(): void {
    cancelWatchdog = undefined;
    if (ports.isVisible()) disconnected();
  }

  function acceptHello(hello: HelloFrame): void {
    const previousBootId = lastBootId;
    lastBootId = hello.bootId;
    retryMs = 1000;
    probe?.abort();
    probe = undefined;
    heartbeatMs = hello.heartbeatMs;
    store.update({ hello });
    resetWatchdog();
    if (active && previousBootId !== undefined) {
      for (const listener of reconnectListeners) {
        listener(previousBootId !== hello.bootId);
      }
    }
  }

  function receive(data: unknown): void {
    if (typeof data !== 'string') return;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!object(frame)) return;
    if (!store.state.hello) {
      const hello = frame.type === 'hello' && asHello(frame);
      if (hello) acceptHello(hello);
      return;
    }
    if (frame.type === 'ping' || frame.type === 'changed') resetWatchdog();
    if (frame.type === 'changed' && object(frame.events)) combine(frame.events);
  }

  function combine(events: Record<string, unknown>): void {
    for (const [name, change] of Object.entries(events)) {
      if (!knownCollections.has(name)) continue;
      const key = name as EventCollection;
      const merged = mergeInvalidation(pending[key], change);
      if (merged) pending[key] = merged;
    }
    if (!cancelFlush && Object.keys(pending).length) {
      cancelFlush = ports.clock.after(50, flush);
    }
  }

  function flush(): void {
    cancelFlush = undefined;
    const batch = pending;
    pending = {};
    const current = socket;
    for (const listener of listeners) {
      if (socket !== current) break;
      listener(batch);
    }
  }

  return {
    get state() {
      return store.state;
    },
    subscribe: store.subscribe,
    onChanged,
    onReconnect,
    start,
    stop,
  };
}

export type EventBus = ReturnType<typeof createEventBus>;
