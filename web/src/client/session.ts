import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { AccountSession, Me, Server } from '../protocol/types.ts';
import type { ProfilePatch } from './account-fields.ts';
import type { ApiClient, ApiOptions, ApiReply } from './api.ts';
import type { Clock, EventBus } from './events.ts';
import { createSettingsRead } from './settings-resource.ts';
import { createState, type StateFactory } from './state.ts';

const SIGN_OUT_FINAL_SAVE_TIMEOUT_MS = 2000;

interface SessionState {
  status: 'booting' | 'signed-out' | 'signed-in' | 'unavailable';
  me: Me | null;
  server: Server | null;
  clockOffsetMs: number;
  isSigningOut: boolean;
  ended: boolean;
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
  clock: Pick<Clock, 'now' | 'after'>;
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
    ended: false,
  });
  let cookieWrite = false;
  let profileWrite = false;
  let refreshVersion = 0;
  let discoveryVersion = 0;

  function clearSession(ended: boolean): void {
    api.advanceGeneration();
    events.stop();
    ports.clearPersonal?.();
    store.update({
      status: 'signed-out',
      me: null,
      server: null,
      clockOffsetMs: 0,
      ended,
    });
  }

  function loseSession(): void {
    clearSession(store.state.ended || store.state.status === 'signed-in');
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
    const reply = await api.request<ApiResponse<'GET /server'>>('/server');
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
        store.update({ me, status: 'signed-in', ended: false });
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
    let reply: ApiReply<ApiResponse<'GET /me'>>;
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
      const reply = await api.request<ApiResponse<'POST /session'>>(
        '/session',
        {
          method: 'POST',
          priority: 'interactive',
          handleUnauthorized: false,
          body: { username, password, deviceName },
        },
      );
      if (api.generation === generation) {
        await restore(generation, reply.data.me).catch(ignoreBackgroundError);
      }
    } finally {
      cookieWrite = false;
    }
  }

  function joinFinalSave(): Promise<void> {
    if (!ports.beforeSignOut) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const cancel = ports.clock.after(SIGN_OUT_FINAL_SAVE_TIMEOUT_MS, finish);
      function finish() {
        cancel();
        resolve();
      }
      try {
        // Both outcomes are best effort, including rejection after expiry.
        ports.beforeSignOut!().then(finish, finish);
      } catch {
        finish();
      }
    });
  }

  async function signOut(): Promise<void> {
    if (cookieWrite || store.state.status !== 'signed-in') return;
    cookieWrite = true;
    store.update({ isSigningOut: true });
    try {
      await joinFinalSave();
      api.advanceGeneration();
      events.stop();
      await api.request('/session', {
        method: 'DELETE',
        priority: 'interactive',
        handleUnauthorized: false,
      });
      clearSession(false);
    } catch (error) {
      if (classifyProbe(error) === 'unauthorized') clearSession(false);
      else {
        if (store.state.status === 'signed-in') events.start();
        throw error;
      }
    } finally {
      cookieWrite = false;
      store.update({ isSigningOut: false });
    }
  }

  // Both the write receipt and the events close can prove the old session
  // ended. Do not announce a specific mutation based on a close alone.
  async function endWith(path: string, options: ApiOptions): Promise<void> {
    if (cookieWrite || store.state.status !== 'signed-in') return;
    const generation = api.generation;
    cookieWrite = true;
    store.update({ isSigningOut: true });
    try {
      await api.request(path, { ...options, priority: 'interactive' });
      if (generation === api.generation) loseSession();
    } catch (error) {
      if (generation === api.generation) throw error;
    } finally {
      cookieWrite = false;
      store.update({ isSigningOut: false });
    }
  }

  async function updateProfile(body: ProfilePatch): Promise<void> {
    if (
      !Object.keys(body).length || profileWrite || cookieWrite ||
      store.state.status !== 'signed-in'
    ) return;
    const generation = api.generation;
    profileWrite = true;
    try {
      const { data } = await api.request<ApiResponse<'PATCH /me'>>('/me', {
        method: 'PATCH',
        body,
        priority: 'interactive',
      });
      if (generation !== api.generation) return;
      // Fence a GET that started before the PATCH receipt. Read again to
      // reconcile any external edit that arrived during the write.
      ++refreshVersion;
      await applyMe(data.me);
      void refreshMe().catch(ignoreBackgroundError);
    } finally {
      profileWrite = false;
    }
  }

  function sessions() {
    return createSettingsRead(ports, async function read(signal) {
      const { data } = await api.request<ApiResponse<'GET /me/sessions'>>(
        '/me/sessions',
        { signal },
      );
      return data.sessions;
    }, (changes) => !!changes.sessions);
  }

  async function revokeSession(session: AccountSession): Promise<void> {
    const path = `/me/sessions/${encodeURIComponent(session.id)}`;
    if (session.isCurrent) await endWith(path, { method: 'DELETE' });
    else if (store.state.status === 'signed-in' && !cookieWrite) {
      await api.request(path, { method: 'DELETE', priority: 'interactive' });
    }
  }

  async function refreshMe(): Promise<void> {
    if (store.state.status !== 'signed-in' || store.state.isSigningOut) return;
    const generation = api.generation;
    const sequence = ++refreshVersion;
    const { data } = await api.request<ApiResponse<'GET /me'>>('/me', {
      priority: 'background',
    });
    if (api.generation !== generation || sequence !== refreshVersion) return;
    await applyMe(data.me);
  }

  async function applyMe(me: Me): Promise<void> {
    const old = store.state.me;
    if (old?.id !== me.id || old.auth.sessionId !== me.auth.sessionId) {
      await boot();
    } else store.update({ me });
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
    clearSession(false);
  }

  return {
    get state() {
      return store.state;
    },
    subscribe: store.subscribe,
    boot,
    signIn,
    signOut,
    updateProfile,
    sessions,
    revokeSession,
    revokeAllSessions: () => endWith('/me/sessions', { method: 'DELETE' }),
    changePassword: (current: string, next: string) =>
      endWith('/me/password', { method: 'PUT', body: { current, new: next } }),
    loseSession,
    probeMe,
    dispose,
  };
}

export type Session = ReturnType<typeof createSession>;
