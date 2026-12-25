import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { JsonValue, PreferencesSnapshot } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';

export interface PreferenceStorage {
  read(key: string): string | null;
  write(key: string, value: string | null): void;
}

interface PreferencesState {
  snapshot: PreferencesSnapshot | null;
  theme: string | null;
  selectedPlayerId: string | null;
  error: unknown;
}

interface Intent {
  value: JsonValue;
}

function optimisticSnapshot(
  snapshot: PreferencesSnapshot,
  pending: ReadonlyMap<string, Intent>,
): PreferencesSnapshot {
  const preferences = { ...snapshot.preferences };
  for (const [key, { value }] of pending) {
    if (value !== null) {
      Object.defineProperty(preferences, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else if (Object.hasOwn(snapshot.defaults, key)) {
      preferences[key] = snapshot.defaults[key];
    } else delete preferences[key];
  }
  return { ...snapshot, preferences };
}

function expectedRevisions(
  snapshot: PreferencesSnapshot,
  batch: ReadonlyMap<string, Intent>,
): Record<string, number> {
  return Object.fromEntries(
    [...batch.keys()].map((key) => [key, snapshot.revisions[key] ?? 0]),
  );
}

export function createPreferences(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  storage: PreferenceStorage;
  factory?: StateFactory;
}) {
  const { api, storage } = ports;
  const store = (ports.factory ?? createState)<PreferencesState>({
    snapshot: null,
    theme: storage.read('theme'),
    selectedPlayerId: storage.read('selectedPlayerId'),
    error: null,
  });
  let confirmed: PreferencesSnapshot | null = null;
  const pending = new Map<string, Intent>();
  let generation: number | null = null;
  let lifetime = 0;
  let needsRead = false;
  let working = false;

  function isCurrent(at: number): boolean {
    return at === lifetime && generation === api.generation;
  }

  function publish(): void {
    if (!confirmed) return;
    const snapshot = optimisticSnapshot(confirmed, pending);
    const theme = typeof snapshot.preferences.theme === 'string'
      ? snapshot.preferences.theme
      : null;
    // Startup cache reflects the last server-accepted value, not a pending edit.
    storage.write(
      'theme',
      typeof confirmed.preferences.theme === 'string'
        ? confirmed.preferences.theme
        : null,
    );
    store.update({ snapshot, theme });
  }

  function reset(): void {
    lifetime++;
    generation = null;
    needsRead = false;
    working = false;
    confirmed = null;
    pending.clear();
    store.update({ snapshot: null, theme: storage.read('theme'), error: null });
  }

  function start(): void {
    if (generation === api.generation) return;
    reset();
    generation = api.generation;
    refresh();
  }

  function refresh(): void {
    if (!isCurrent(lifetime)) return;
    needsRead = true;
    pump();
  }

  function retry(): void {
    store.update({ error: null });
    refresh();
  }

  function update(changes: Record<string, JsonValue>): void {
    if (!isCurrent(lifetime)) return;
    for (const [key, value] of Object.entries(changes)) {
      pending.set(key, { value });
    }
    publish();
    pump();
  }

  function selectPlayer(id: string | null): void {
    storage.write('selectedPlayerId', id);
    store.update({ selectedPlayerId: id });
  }

  async function read(at: number): Promise<void> {
    const { data } = await api.request<ApiResponse<'GET /me/preferences'>>(
      '/me/preferences',
      { priority: 'background' },
    );
    if (!isCurrent(at)) return;
    confirmed = data;
    publish();
  }

  async function patch(
    batch: ReadonlyMap<string, Intent>,
    snapshot: PreferencesSnapshot,
  ): Promise<PreferencesSnapshot> {
    const { data } = await api.request<
      ApiResponse<'PATCH /me/preferences'>
    >('/me/preferences', {
      method: 'PATCH',
      priority: 'background',
      body: {
        preferences: Object.fromEntries(
          [...batch].map(([key, intent]) => [key, intent.value]),
        ),
        revisions: expectedRevisions(snapshot, batch),
      },
    });
    return data;
  }

  async function write(
    at: number,
    snapshot: PreferencesSnapshot,
  ): Promise<void> {
    const batch = new Map(pending);
    let error: unknown = null;
    try {
      let data: PreferencesSnapshot | null = null;
      try {
        data = await patch(batch, snapshot);
      } catch (failure) {
        if (!isCurrent(at)) return;
        if (
          !(failure instanceof ApiError && failure.status === 409 &&
            failure.code === 'revision_conflict')
        ) throw failure;
        await read(at);
        if (!isCurrent(at)) return;
        // Do not replay edits superseded while the rejected batch was in flight.
        for (const [key, intent] of batch) {
          if (pending.get(key) !== intent) batch.delete(key);
        }
        if (batch.size && confirmed) data = await patch(batch, confirmed);
      }
      if (isCurrent(at) && data) confirmed = data;
    } catch (failure) {
      error = failure;
      if (isCurrent(at)) needsRead = true;
    } finally {
      if (isCurrent(at)) {
        for (const [key, intent] of batch) {
          if (pending.get(key) === intent) pending.delete(key);
        }
        publish();
        store.update({ error });
      }
    }
  }

  function pump(): void {
    if (
      working || !isCurrent(lifetime) ||
      (!needsRead && (!confirmed || pending.size === 0))
    ) return;
    working = true;
    void cycle(lifetime);
  }

  async function cycle(at: number): Promise<void> {
    try {
      if (needsRead) {
        needsRead = false;
        await read(at);
      } else if (confirmed) await write(at, confirmed);
    } catch (error) {
      if (isCurrent(at)) store.update({ error });
    } finally {
      if (isCurrent(at)) {
        working = false;
        pump();
      }
    }
  }

  const releaseChanges = ports.events.onChanged(function invalidate(changes) {
    if (changes.preferences) refresh();
  });
  const releaseReconnect = ports.events.onReconnect(refresh);

  function dispose(): void {
    releaseChanges();
    releaseReconnect();
    reset();
  }

  return {
    get state() {
      return store.state;
    },
    subscribe: store.subscribe,
    start,
    reset,
    update,
    refresh,
    retry,
    selectPlayer,
    dispose,
  };
}
