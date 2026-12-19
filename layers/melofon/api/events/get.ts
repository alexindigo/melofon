import type { Authentication, HatContext, HatRequest } from '#melofon/types.ts';
import {
  authenticateCredential,
  effectiveAdmin,
  requestCredential,
} from '#melofon/auth.ts';
import { checkOrigin } from '#melofon/origin.ts';
import { fail } from '#melofon/errors.ts';
import { apiIdentity } from '#melofon/discovery.ts';
import {
  mergeEvent,
  mergeLibraryEvents,
  type PendingEvents,
  projectEvents,
} from '#melofon/events.ts';

function credentialId(auth: Authentication) {
  return auth.kind === 'session' ? auth.sessionId : auth.apiKeyId;
}

export default async function (request: HatRequest, context: HatContext) {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    fail(426, 'upgrade_required', 'WebSocket upgrade required');
  }
  await checkOrigin(request, context);
  const { sessions, apiKeys, notify, state } = context.app;
  const credential = requestCredential(request)!;
  const { auth: initialAuth, user } = context.state;
  const id = credentialId(initialAuth);
  const heartbeatMs = Number(await state.getTyped('melofon.eventsHeartbeatMs'));
  const maxIds = Number(await state.getTyped('melofon.eventsMaxIds'));
  const drainMs = Number(await state.getTyped('melofon.eventsDrainMs'));
  let socket: WebSocket | undefined;
  let closed = false;
  let ready = false;
  let scheduled = false;
  let sending = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const pending: PendingEvents = new Map();
  // Keep restricted ids separate until the fresh send-time role check. A
  // public and admin emit of the same name must not change each other's access.
  const adminPending: PendingEvents = new Map();
  const hasPending = () => pending.size > 0 || adminPending.size > 0;
  let unsubscribe = () => {};
  let unend = () => {};
  function cleanup() {
    closed = true;
    pending.clear();
    adminPending.clear();
    clearInterval(heartbeat);
    clearTimeout(retry);
    clearTimeout(expiry);
    unsubscribe();
    unend();
  }
  function signedOut() {
    cleanup();
    if (socket?.readyState === WebSocket.OPEN) {
      socket.close(4401, 'signed_out');
    }
  }
  async function current() {
    const auth = await authenticateCredential(context.app, credential, {
      touch: false,
    });
    if (!auth || auth.user.id !== user.id || credentialId(auth.auth) !== id) {
      signedOut();
      return null;
    }
    return closed ? null : auth;
  }
  function checkAtExpiry(expiresAtMs: number) {
    // setTimeout cannot represent all valid key lifetimes in one interval.
    const delay = Math.min(Math.max(0, expiresAtMs - Date.now()), 2147483647);
    expiry = setTimeout(() => {
      void current().then((auth) => {
        if (auth) checkAtExpiry(expiresAtMs);
      }).catch(signedOut);
    }, delay);
  }
  function schedule() {
    if (!ready || closed || scheduled || sending || retry !== undefined) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      void flush();
    });
  }
  function waitForDrain() {
    if (retry !== undefined || closed) return;
    retry = setTimeout(() => {
      retry = undefined;
      schedule();
    }, drainMs);
  }
  async function flush() {
    if (closed || !socket || !hasPending()) return;
    // One bounded accumulator, not a queue of frames/promises. Keep merging
    // while output drains or the single fresh-auth read is in flight.
    if (socket.bufferedAmount > 0) {
      waitForDrain();
      return;
    }
    sending = true;
    try {
      const auth = await current();
      if (!auth || socket.readyState !== WebSocket.OPEN) return;
      if (effectiveAdmin(auth.user, auth.auth)) {
        for (const [collection, change] of adminPending) {
          mergeEvent(pending, collection, change, maxIds);
        }
      }
      const events = Object.fromEntries(pending);
      pending.clear();
      adminPending.clear();
      if (Object.keys(events).length) {
        socket.send(JSON.stringify({ type: 'changed', events }));
      }
    } catch {
      signedOut();
    } finally {
      sending = false;
      if (hasPending()) schedule();
    }
  }
  unsubscribe = notify.subscribe((names, ids, audience) => {
    if (closed) return;
    if (
      audience !== 'all' && audience !== 'admins' &&
      audience?.userId !== user.id
    ) return;
    const target = audience === 'admins' ? adminPending : pending;
    for (const event of projectEvents(names, ids)) {
      mergeEvent(target, event.collection, event.change, maxIds);
    }
    if (names.includes('library')) mergeLibraryEvents(target, ids, maxIds);
    if (hasPending()) schedule();
  });
  unend = initialAuth.kind === 'session'
    ? sessions.onSessionsEnded((event) => {
      if (event.sessionIds.includes(id)) signedOut();
    })
    : apiKeys.onKeysEnded((event) => {
      if (event.keyIds.includes(id)) signedOut();
    });
  try {
    const upgrade = request.upgrade({}); // Keep Deno's default idleTimeout on.
    void upgrade.socket.then((ws) => {
      socket = ws;
      ws.onclose = cleanup;
      ws.onerror = cleanup;
      ws.onopen = () => {
        void (async () => {
          if (closed) {
            ws.close(4401, 'signed_out');
            return;
          }
          const auth = await current();
          if (!auth) return;
          if (auth.expiresAtMs !== null) checkAtExpiry(auth.expiresAtMs);
          ws.send(JSON.stringify({
            type: 'hello',
            version: 1,
            api: apiIdentity,
            heartbeatMs,
            bootId: notify.bootId,
          }));
          ready = true;
          schedule();
          let checking = false;
          heartbeat = setInterval(() => {
            if (closed || checking) return;
            checking = true;
            void current().then((auth) => {
              if (
                auth && ws.readyState === WebSocket.OPEN &&
                ws.bufferedAmount === 0
              ) {
                ws.send(JSON.stringify({ type: 'ping' }));
              }
            }).catch(signedOut).finally(() => {
              checking = false;
            });
          }, heartbeatMs);
        })().catch(signedOut);
      };
    }).catch(cleanup);
    return upgrade.response;
  } catch (error) {
    cleanup();
    throw error;
  }
}
