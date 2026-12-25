import { hasFeature, hasRight } from '../protocol/capabilities.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiFeature, ApiRight, Me, Server } from '../protocol/types.ts';
import type { ApiClient, ApiOptions } from './api.ts';
import type { EventBus, Invalidations } from './events.ts';
import { createState, type StateFactory } from './state.ts';

export interface SettingsPorts {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  account(): Me | null;
  server(): Server | null;
  factory?: StateFactory;
}

export function requireAdmin(
  ports: Pick<SettingsPorts, 'account' | 'server'>,
  right: ApiRight,
  feature?: ApiFeature,
): void {
  if (
    !hasRight(ports.account(), right) ||
    (feature && !hasFeature(ports.server(), feature))
  ) {
    throw new ApiError(403, {
      code: 'forbidden',
      message: 'You do not have access to this action.',
    });
  }
}

export async function adminRequest<T>(
  ports: SettingsPorts,
  right: ApiRight,
  path: string,
  options?: ApiOptions,
  feature?: ApiFeature,
): Promise<T> {
  requireAdmin(ports, right, feature);
  return (await ports.api.request<T>(path, options)).data;
}

/** A view-scoped read. Keep the previous result while refreshing and coalesce
 * invalidations during a request into one follow-up read. */
export function createSettingsRead<T>(
  ports: Pick<SettingsPorts, 'api' | 'events' | 'factory'>,
  read: (signal: AbortSignal) => Promise<T>,
  invalidated: (changes: Invalidations) => boolean,
) {
  const empty = { data: null as T | null, error: null as unknown, busy: false };
  const store = (ports.factory ?? createState)(empty);
  const controller = new AbortController();
  const generation = ports.api.generation;
  let pending: Promise<void> | undefined;
  let again = false;

  function current(): boolean {
    return !controller.signal.aborted && generation === ports.api.generation;
  }

  async function run(): Promise<void> {
    try {
      if (!current()) return;
      store.update({ busy: true, error: null });
      do {
        again = false;
        try {
          const data = await read(controller.signal);
          if (current()) store.update({ data, error: null });
        } catch (error) {
          if (current()) store.update({ error });
        }
      } while (again && current());
    } finally {
      // Clear the in-flight marker in the same turn as the last `again`
      // check, or an invalidation can get queued after the loop has exited.
      pending = undefined;
      if (current()) store.update({ busy: false });
    }
  }

  function refresh(): Promise<void> {
    if (!current()) return Promise.resolve();
    if (pending) {
      again = true;
      return pending;
    }
    return pending = Promise.resolve().then(run);
  }

  const unwatch = ports.events.onChanged(function invalidate(changes) {
    if (invalidated(changes)) void refresh();
  });
  const disconnect = ports.events.onReconnect(refresh);
  void refresh();

  function dispose(): void {
    controller.abort();
    unwatch();
    disconnect();
    store.update(empty);
  }

  return {
    get state() {
      return store.state;
    },
    refresh,
    dispose,
  };
}
