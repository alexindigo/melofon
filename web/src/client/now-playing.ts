import type { ApiResponse } from '../protocol/responses.ts';
import type { AppNowPlaying, ServerNowPlaying } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import { resolvePlaybackArtwork } from './catalog-query.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';

export type HouseholdPlayback = ServerNowPlaying | AppNowPlaying;

/** A household row follows a player, not the detached response object. */
export function householdPlaybackKey(entry: HouseholdPlayback): string {
  return entry.playbackSource === 'server'
    ? JSON.stringify(['server', entry.playerId])
    : JSON.stringify(['app', entry.user.id, entry.appPlayerId]);
}

export function householdPlaybackLabel(entry: HouseholdPlayback): string {
  return entry.playbackSource === 'server' ? entry.playerName : entry.client;
}

interface HouseholdState {
  entries: HouseholdPlayback[];
  loading: boolean;
  error: unknown;
}

const empty: HouseholdState = { entries: [], loading: false, error: null };

export function createNowPlaying(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  factory?: StateFactory;
}) {
  const { api } = ports;
  const store = (ports.factory ?? createState)(empty);
  let generation = api.generation;
  let visible = false;
  let read: AbortController | undefined;

  async function refresh(): Promise<void> {
    if (!visible || generation !== api.generation) return;
    read?.abort();
    const request = read = new AbortController();
    const current = () => read === request && generation === api.generation;
    store.update({ loading: true, error: null });
    try {
      const { data, url } = await api.request<
        ApiResponse<'GET /now-playing'>
      >('/now-playing', { signal: request.signal });
      if (current()) {
        store.update({
          entries: data.nowPlaying.map((row) =>
            resolvePlaybackArtwork(row, url)
          ),
        });
      }
    } catch (error) {
      if (current()) store.update({ error });
    } finally {
      if (current()) {
        read = undefined;
        store.update({ loading: false });
      }
    }
  }

  function show(next: boolean): Promise<void> | undefined {
    if (visible === next && generation === api.generation) return;
    read?.abort();
    read = undefined;
    visible = next;
    generation = api.generation;
    store.update(empty);
    if (next) return refresh();
  }

  const unwatch = ports.events.onChanged((changes) => {
    if (
      changes['now-playing'] || changes.libraries?.aspects.includes('catalog')
    ) void refresh();
  });
  const unlisten = ports.events.onReconnect(refresh);

  function dispose(): void {
    show(false);
    unwatch();
    unlisten();
  }

  return {
    get state() {
      return store.state;
    },
    show,
    refresh,
    dispose,
  };
}

export type NowPlaying = ReturnType<typeof createNowPlaying>;
