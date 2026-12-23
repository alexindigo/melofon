import { separateIcy } from './icy.ts';
import { createOperationScope } from './operations.ts';
import type { createRadioSource, RadioSource } from './radio-source.ts';
import { ownResponseBody } from './response-body.ts';
import type { Sessions } from './sessions.ts';
import type { State } from './state.ts';
import type { Store } from './store/index.ts';

type Failure =
  | 'not_found'
  | 'unauthenticated'
  | 'source_unavailable'
  | 'too_many_streams';
type Relay =
  | { contentType: string; body: ReadableStream<Uint8Array> }
  | { error: Failure };

async function openStationAudio(source: RadioSource, signal: AbortSignal) {
  try {
    const { response } = await source.open();
    signal.throwIfAborted();
    const contentType = response.headers.get('content-type');
    if (
      !contentType ||
      !/^audio\/[\w!#$%&'*+.^`|~-]+(?:\s*;|$)/i.test(contentType)
    ) {
      throw new Error('Station did not return an audio Content-Type');
    }
    const body = ownResponseBody(
      separateIcy(response.body!, response.headers, () => {}),
      () => source.close(),
      signal,
    );
    return { contentType, body };
  } catch (error) {
    await source.close();
    throw error;
  }
}

export function createRadioRelay(deps: {
  store: Pick<Store, 'radio' | 'sessions'>;
  state: State;
  sessions: Pick<Sessions, 'onSessionsEnded'>;
  sources: ReturnType<typeof createRadioSource>;
}) {
  const operations = createOperationScope('Radio relays');
  const pending = new Set<{
    id: string;
    sessionId: string;
    abort: AbortController;
    admitted: boolean;
  }>();
  const limits = { relayMaxPerSession: 2, relayMaxTotal: 8 } as const;
  for (const [key, value] of Object.entries(limits)) {
    deps.state.declare(`radio.${key}`, {
      type: 'integer',
      minimum: 1,
      default: value,
    });
  }
  const unend = deps.sessions.onSessionsEnded(({ sessionIds }) => {
    for (const relay of pending) {
      if (sessionIds.includes(relay.sessionId)) {
        relay.abort.abort('unauthenticated' satisfies Failure);
      }
    }
  });

  function admit(
    relay: { sessionId: string; admitted: boolean },
    perSession: number,
    total: number,
  ) {
    let opened = 0;
    let session = 0;
    for (const other of pending) {
      if (!other.admitted) continue;
      opened++;
      if (other.sessionId === relay.sessionId) session++;
    }
    if (opened >= total || session >= perSession) return false;
    relay.admitted = true;
    return true;
  }

  function open(
    id: string,
    userId: string,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<Relay> {
    const result = Promise.withResolvers<Relay>();
    void operations.run(async (operation) => {
      const relay = {
        id,
        sessionId,
        abort: new AbortController(),
        admitted: false,
      };
      const lifetime = AbortSignal.any([
        operation.signal,
        signal,
        relay.abort.signal,
      ]);
      pending.add(relay);
      try {
        const [perSession, total, sessions, station] = await Promise.all([
          deps.state.getTyped('radio.relayMaxPerSession'),
          deps.state.getTyped('radio.relayMaxTotal'),
          // The request guard may have authenticated just before revocation.
          // Subscribe before this read to cover both sides of the race.
          deps.store.sessions.list(userId),
          deps.store.radio.get(id),
        ]);
        if (
          relay.abort.signal.reason === 'unauthenticated' ||
          !sessions.some((s) => s.id === sessionId)
        ) {
          return result.resolve({ error: 'unauthenticated' });
        }
        if (!station || relay.abort.signal.reason === 'not_found') {
          return result.resolve({ error: 'not_found' });
        }
        lifetime.throwIfAborted();
        if (!admit(relay, Number(perSession), Number(total))) {
          return result.resolve({ error: 'too_many_streams' });
        }
        try {
          const { contentType, body } = await openStationAudio(
            deps.sources.session(
              station.streamUrl,
              lifetime,
              'core.radio-relay',
            ),
            lifetime,
          );
          result.resolve({ contentType, body: body.stream });
          await body.settled.catch(() => {});
        } catch {
          const reason = relay.abort.signal.reason;
          result.resolve({
            error: reason === 'unauthenticated' || reason === 'not_found'
              ? reason
              : 'source_unavailable',
          });
        }
      } finally {
        pending.delete(relay);
      }
    }).catch(result.reject);
    return result.promise;
  }

  return {
    open,
    stationChanged(id: string) {
      for (const relay of pending) {
        if (relay.id === id) relay.abort.abort('not_found' satisfies Failure);
      }
    },
    async close() {
      unend();
      await operations.close();
    },
  };
}
