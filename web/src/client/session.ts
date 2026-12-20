import { ApiError } from '../protocol/errors.ts';
import type { Me, Server } from '../protocol/types.ts';
import type { ApiClient, ApiReply } from './api.ts';
import type { Clock, EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';

interface SessionState {
  status: 'booting' | 'signed-out' | 'signed-in' | 'unavailable';
  me: Me | null;
  server: Server | null;
  clockOffsetMs: number;
  isSigningOut: boolean;
}

export function estimateClockOffset(
  serverAtMs: number,
  sentAtMs: number,
  receivedAtMs: number,
): number {
  return serverAtMs - (sentAtMs + receivedAtMs) / 2;
}

export function createSession(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'start' | 'stop' | 'onChanged' | 'onReconnect'>;
  clock: Pick<Clock, 'now'>;
  clearPersonal?: () => void;
  beforeSignOut?: () => Promise<void>;
  factory?: StateFactory;
}) {
  const { api, events } = ports;
  const store = (ports.factory ?? createState)<SessionState>({
    status: 'booting',
    me: null,
    server: null,
    clockOffsetMs: 0,
    isSigningOut: false,
  });
  let cookieWrite = false;
  let refreshVersion = 0;
  let discoveryVersion = 0;

  function loseSession(): void {
    api.advanceGeneration();
    events.stop();
    ports.clearPersonal?.();
    store.update({
      status: 'signed-out',
      me: null,
      server: null,
      clockOffsetMs: 0,
    });
  }

  function probeMe(
    signal: AbortSignal,
  ): Promise<'signed-in' | 'unauthorized' | 'unavailable'> {
    return api.request('/me', {
      signal,
      priority: 'interactive',
      handleUnauthorized: false,
    })
      .then(() => 'signed-in' as const, classifyProbe);
  }

  function classifyProbe(error: unknown): 'unauthorized' | 'unavailable' {
    return error instanceof ApiError && error.status === 401
      ? 'unauthorized'
      : 'unavailable';
  }

  async function discover(generation: number): Promise<void> {
    const sequence = ++discoveryVersion;
    const sent = ports.clock.now();
    const reply = await api.request<{ server: Server }>('/server');
    if (api.generation !== generation || sequence !== discoveryVersion) return;
    const { server } = reply.data;
    const sample = server.startedAtMs + server.uptimeMs;
    const date = Date.parse(reply.headers.get('Date') ?? '');
    const serverAt = Number.isFinite(sample) ? sample : date;
    store.update({
      server,
      clockOffsetMs: Number.isFinite(serverAt)
        ? estimateClockOffset(serverAt, sent, ports.clock.now())
        : store.state.clockOffsetMs,
    });
  }

  async function restore(generation: number, me: Me): Promise<void> {
    try {
      await discover(generation);
    } finally {
      if (api.generation === generation) {
        store.update({ me, status: 'signed-in' });
        events.start();
      }
    }
  }

  async function boot(): Promise<void> {
    if (cookieWrite) return;
    const generation = api.advanceGeneration();
    events.stop();
    ports.clearPersonal?.();
    store.update({
      status: 'booting',
      me: null,
      server: null,
      clockOffsetMs: 0,
    });
    let reply: ApiReply<{ me: Me }>;
    try {
      reply = await api.request('/me', { handleUnauthorized: false });
    } catch (error) {
      if (api.generation === generation) {
        store.update({
          status: classifyProbe(error) === 'unauthorized'
            ? 'signed-out'
            : 'unavailable',
        });
      }
      return;
    }
    if (api.generation === generation) {
      await restore(generation, reply.data.me).catch(ignoreBackgroundError);
    }
  }

  async function signIn(
    username: string,
    password: string,
    deviceName: string,
  ): Promise<void> {
    if (cookieWrite) return;
    cookieWrite = true;
    try {
      const generation = api.advanceGeneration();
      events.stop();
      ports.clearPersonal?.();
      store.update({
        status: 'signed-out',
        me: null,
        server: null,
        clockOffsetMs: 0,
      });
      const reply = await api.request<{ me: Me; key: null }>('/session', {
        method: 'POST',
        priority: 'interactive',
        handleUnauthorized: false,
        body: { username, password, deviceName },
      });
      if (api.generation === generation) {
        await restore(generation, reply.data.me).catch(ignoreBackgroundError);
      }
    } finally {
      cookieWrite = false;
    }
  }

  async function signOut(): Promise<void> {
    if (cookieWrite || store.state.status !== 'signed-in') return;
    cookieWrite = true;
    store.update({ isSigningOut: true });
    try {
      if (ports.beforeSignOut) await ports.beforeSignOut();
      api.advanceGeneration();
      events.stop();
      await api.request('/session', {
        method: 'DELETE',
        priority: 'interactive',
        handleUnauthorized: false,
      });
      loseSession();
    } catch (error) {
      if (classifyProbe(error) === 'unauthorized') loseSession();
      else {
        if (store.state.status === 'signed-in') events.start();
        throw error;
      }
    } finally {
      cookieWrite = false;
      store.update({ isSigningOut: false });
    }
  }

  async function refreshMe(): Promise<void> {
    if (store.state.status !== 'signed-in' || store.state.isSigningOut) return;
    const generation = api.generation;
    const sequence = ++refreshVersion;
    const { data } = await api.request<{ me: Me }>('/me', {
      priority: 'background',
    });
    if (api.generation !== generation || sequence !== refreshVersion) return;
    const old = store.state.me;
    if (
      old?.id !== data.me.id || old.auth.sessionId !== data.me.auth.sessionId
    ) {
      await boot();
    } else store.update({ me: data.me });
  }

  function ignoreBackgroundError(): void {
    // Current-generation 401 is handled by the API port. On transport errors
    // keep the last confirmed snapshot until the next hello/invalidation.
  }

  const releaseChanges = events.onChanged(function updateAccount(changes) {
    if (changes.me || changes.sessions) {
      void refreshMe().catch(ignoreBackgroundError);
    }
  });
  const releaseReconnect = events.onReconnect(function refetchSession() {
    void refreshMe().catch(ignoreBackgroundError);
    void discover(api.generation).catch(ignoreBackgroundError);
  });

  function dispose(): void {
    releaseChanges();
    releaseReconnect();
    loseSession();
  }

  return {
    get state() {
      return store.state;
    },
    subscribe: store.subscribe,
    boot,
    signIn,
    signOut,
    loseSession,
    probeMe,
    dispose,
  };
}

export type Session = ReturnType<typeof createSession>;
