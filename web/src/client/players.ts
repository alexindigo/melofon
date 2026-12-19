import type {
  Invalidation,
  PlayerDetails,
  PlayerSummary,
} from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';

export type MediaReference =
  | { kind: 'song' | 'album' | 'artist'; id: string }
  | { kind: 'folder'; libraryId: string; path: string };

export interface EnqueueOptions {
  where?: 'end' | 'next' | 'mix';
  clear?: boolean;
  startPlaying?: boolean;
}

export type TransportCommand = 'play' | 'pause' | 'previous' | 'next';

interface PlayersState {
  players: PlayerSummary[];
  selectedId: string | null;
  player: PlayerDetails | null;
  hasQueueItems: boolean;
  busy: boolean;
  error: unknown;
}

const empty: PlayersState = {
  players: [],
  selectedId: null,
  player: null,
  hasQueueItems: false,
  busy: false,
  error: null,
};

export function projectedPosition(
  player: PlayerDetails,
  nowMs: number,
  clockOffsetMs: number,
): number {
  if (!player.current) return 0;
  const elapsed = player.state === 'playing'
    ? Math.max(0, nowMs + clockOffsetMs - player.positionAtMs) *
      player.current.playbackRate
    : 0;
  const position = Math.max(0, player.positionMs + elapsed);
  return player.durationMs > 0
    ? Math.min(player.durationMs, position)
    : position;
}

export function playingSong(player: PlayerDetails | null) {
  return player?.state === 'playing' && player.current?.kind === 'song'
    ? player.current.song
    : null;
}

export function playbackTitle(
  current: PlayerDetails['current'] | undefined,
): string {
  if (!current) return 'Nothing playing';
  if (current.kind === 'song') return current.song.label;
  return current.media.streamTitle || current.media.title || 'Now playing';
}

function affected(change: Invalidation | undefined, id: string): boolean {
  return !!change && (change.ids === '*' || change.ids.includes(id));
}

export function createPlayers(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  remembered(): string | null;
  remember(id: string): void;
  factory?: StateFactory;
}) {
  const { api } = ports;
  const store = (ports.factory ?? createState)(empty);
  let generation: number | null = null;
  let listRead: AbortController | undefined;
  let detailRead: AbortController | undefined;
  let selection = 0;

  function isCurrent(): boolean {
    return generation === api.generation;
  }

  function reset(): void {
    generation = null;
    listRead?.abort();
    listRead = undefined;
    changeSelection(null);
    store.update(empty);
  }

  function changeSelection(id: string | null): void {
    selection++;
    detailRead?.abort();
    detailRead = undefined;
    store.update({
      selectedId: id,
      player: null,
      hasQueueItems: false,
      busy: false,
      error: null,
    });
  }

  function select(id: string): void {
    if (
      !isCurrent() || store.state.selectedId === id ||
      !store.state.players.some((player) => player.id === id)
    ) return;
    ports.remember(id);
    changeSelection(id);
    void refreshDetail();
  }

  async function refreshList(): Promise<void> {
    if (!isCurrent()) return;
    listRead?.abort();
    const read = listRead = new AbortController();
    try {
      const { data: { players } } = await api.request<
        { players: PlayerSummary[] }
      >('/players', {
        signal: read.signal,
      });
      if (read !== listRead || !isCurrent()) return;
      const wanted = store.state.selectedId ?? ports.remembered();
      const id = (players.find((item) => item.id === wanted) ??
        players.find((item) => item.isDefault) ?? players[0])?.id ?? null;
      store.update({ players });
      if (id !== store.state.selectedId) changeSelection(id);
      await refreshDetail();
    } catch (error) {
      if (read === listRead && isCurrent()) store.update({ error });
    } finally {
      if (read === listRead) listRead = undefined;
    }
  }

  function playerPath(id: string): string {
    return `/players/${encodeURIComponent(id)}`;
  }

  async function refreshDetail(): Promise<void> {
    const id = store.state.selectedId;
    if (!id || !isCurrent()) return;
    detailRead?.abort();
    const read = detailRead = new AbortController();
    try {
      const { data: { player } } = await api.request<{ player: PlayerDetails }>(
        playerPath(id),
        {
          priority: 'interactive',
          signal: read.signal,
        },
      );
      if (read !== detailRead || !isCurrent()) return;
      // A stopped player can still have queued media; current alone cannot
      // distinguish that from an empty queue. Only read one record when idle.
      let hasQueueItems = true;
      if (player.current === null) {
        const { data } = await api.request<{ total: number }>(
          `${playerPath(id)}/queue?view=all&limit=1`,
          {
            priority: 'interactive',
            signal: read.signal,
          },
        );
        hasQueueItems = data.total > 0;
      }
      if (read === detailRead && isCurrent()) {
        store.update({ player, hasQueueItems, error: null });
      }
    } catch (error) {
      if (read === detailRead && isCurrent()) store.update({ error });
    } finally {
      if (read === detailRead) detailRead = undefined;
    }
  }

  async function write(
    run: (player: PlayerDetails) => Promise<unknown>,
  ): Promise<void> {
    const { player, busy } = store.state;
    if (!isCurrent() || !player || busy) return;
    const at = selection;
    function applies(): boolean {
      return isCurrent() && at === selection;
    }
    store.update({ busy: true });
    try {
      await run(player);
    } catch (error) {
      if (applies()) throw error;
    } finally {
      if (applies()) {
        // A conditional edit or transport may fail; read truth, never replay.
        await refreshDetail();
        if (applies()) store.update({ busy: false });
      }
    }
  }

  function command(command: TransportCommand): Promise<void> {
    return write(function send(player) {
      return api.request(`${playerPath(player.id)}/${command}`, {
        method: 'POST',
        priority: 'interactive',
      });
    });
  }

  function enqueue(
    references: readonly MediaReference[],
    options: EnqueueOptions = {},
  ): Promise<void> {
    return write(function send(player) {
      return api.request(`${playerPath(player.id)}/queue/items`, {
        method: 'POST',
        priority: 'interactive',
        body: {
          references: references.map((reference) => ({ ...reference })),
          ...options,
          ...(options.clear ? { expectedVersion: player.queueVersion } : {}),
        },
      });
    });
  }

  /** Snapshot the destination before asynchronous catalog expansion. */
  function captureQueueTarget() {
    if (!isCurrent() || !store.state.player) return null;
    const at = selection;
    return function enqueueIfSelected(
      references: readonly MediaReference[],
      options: EnqueueOptions,
    ): Promise<void> {
      if (!isCurrent() || at !== selection || !store.state.player) {
        throw new Error('The selected player changed. Try again.');
      }
      if (store.state.busy) {
        throw new Error('The player is busy. Try again.');
      }
      return enqueue(references, options);
    };
  }

  function start(): Promise<void> | undefined {
    if (isCurrent()) return;
    reset();
    generation = api.generation;
    return refreshList();
  }

  const releaseChanges = ports.events.onChanged(function invalidate(changes) {
    const id = store.state.selectedId;
    if (changes.players?.aspects.includes('list')) void refreshList();
    else if (
      id &&
      (affected(changes.players, id) || affected(changes.queue, id) ||
        changes.speakers)
    ) {
      void refreshDetail();
    }
  });
  const releaseReconnect = ports.events.onReconnect(refreshList);

  function dispose(): void {
    releaseChanges();
    releaseReconnect();
    reset();
  }

  return {
    get state() {
      return store.state;
    },
    start,
    reset,
    select,
    command,
    enqueue,
    captureQueueTarget,
    refresh: refreshList,
    dispose,
  };
}
