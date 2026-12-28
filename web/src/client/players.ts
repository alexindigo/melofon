import type {
  Artwork,
  Episode,
  Invalidation,
  PlaybackMedia,
  PlayerDetails,
  PlayerSummary,
} from '../protocol/types.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type {
  PlaybackDetails,
  PlaybackTarget,
  TransportCommand,
} from '../protocol/playback.ts';
import type { ApiClient } from './api.ts';
import { resolvePlaybackArtwork } from './catalog-query.ts';
import type { EventBus } from './events.ts';
import type { EpisodeReady } from './episode-playback.ts';
import {
  enqueueBody,
  type EnqueueOptions,
  type MediaReference as QueueReference,
} from './queue.ts';
import { createState, type StateFactory } from './state.ts';

export type { EnqueueOptions } from './queue.ts';

// Library actions do not accept every reference that the queue endpoint does.
export type MediaReference =
  | { kind: 'song' | 'album' | 'artist'; id: string }
  | Extract<QueueReference, { kind: 'folder' }>;

export type PlayerOptions = Partial<
  Pick<
    PlayerDetails,
    'name' | 'repeat' | 'isConsumeEnabled' | 'isShuffleEnabled' | 'crossfadeMs'
  >
>;

interface PlayersState {
  players: PlayerSummary[];
  managedId: string | null;
  managed: PlayerDetails | null;
  managedError: unknown;
  selectedId: string | null;
  player: PlayerDetails | null;
  hasQueueItems: boolean;
  busy: boolean;
  error: unknown;
  volumeIntent: number | null;
}

const empty: PlayersState = {
  players: [],
  managedId: null,
  managed: null,
  managedError: null,
  selectedId: null,
  player: null,
  hasQueueItems: false,
  busy: false,
  error: null,
  volumeIntent: null,
};

export function isNoTarget(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 &&
    error.code === 'no_target';
}

export function playerPath(id: string): string {
  return `/players/${encodeURIComponent(id)}`;
}

export function volumeLevel(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)));
}

export function crossfadeFromField(seconds: string): number | undefined {
  if (!/^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(seconds)) return;
  const ms = Math.round(Number(seconds) * 1000);
  if (ms <= 13000) return ms;
}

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

export function playingSong(player: PlaybackDetails | null) {
  return player?.state === 'playing' && player.current?.kind === 'song'
    ? player.current.song
    : null;
}

export function playbackTitle(
  current: PlaybackMedia | null | undefined,
): string {
  if (!current) return 'Nothing playing';
  if (current.kind === 'song') return current.song.label;
  if (current.kind === 'episode') {
    return current.episode.title || current.episode.podcastTitle ||
      'Untitled episode';
  }
  return current.media.streamTitle || current.media.title || 'Now playing';
}

export function playbackArtist(item: PlaybackMedia | null | undefined) {
  if (!item) return;
  if (item.kind === 'song') return item.song.artistLabel;
  if (item.kind === 'episode') return item.episode.podcastTitle;
  return item.media.artistName;
}

export function playbackDuration(item: PlaybackMedia): number | null {
  if (item.kind === 'song') return item.song.durationMs;
  if (item.kind === 'episode') return item.episode.durationMs;
  return item.media.durationMs;
}

/** The media whose cover an item shows, with the cover it already carries. */
export function playbackCover(item: PlaybackMedia | null | undefined): {
  media: { kind: 'song' | 'episode'; id: string };
  artwork: Artwork | null | undefined;
} | null {
  if (item?.kind === 'song') {
    const { id, artwork } = item.song;
    return { media: { kind: 'song', id }, artwork };
  }
  if (item?.kind === 'episode') {
    const { id, artwork } = item.episode;
    return { media: { kind: 'episode', id }, artwork };
  }
  return null;
}

export function nextRepeat(
  repeat: PlayerDetails['repeat'],
): PlayerDetails['repeat'] {
  return repeat === 'off' ? 'all' : repeat === 'all' ? 'single' : 'off';
}

export function transportAvailability(target: {
  kind: PlaybackTarget['kind'];
  state: Pick<PlaybackTarget['state'], 'player' | 'busy' | 'hasQueueItems'>;
}) {
  const { player, busy, hasQueueItems } = target.state;
  const localStream = target.kind === 'local' &&
    (player?.current?.kind === 'episode' ||
      !!player?.capabilities.isLive && !player.capabilities.isSeekable);
  const active = player?.state === 'playing' || player?.state === 'starting';
  return {
    active,
    canPlayPause: (target.kind === 'local' && active) ||
      (!busy && (hasQueueItems || localStream)),
    canNavigate: !busy && hasQueueItems && !localStream,
    canChangeQueueModes: !!player && !busy && !localStream,
  };
}

function affected(change: Invalidation | undefined, id: string): boolean {
  return !!change && (change.ids === '*' || change.ids.includes(id));
}

function podcastPlayerInvalidated(
  change: Invalidation | undefined,
  player: PlayerDetails | null,
): boolean {
  return !!change && player?.current?.kind === 'episode';
}

export function createPlayers(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  remembered(): string | null;
  remember(id: string): void;
  reportError?(error: unknown): void;
  onPlaybackIntent?(id: string): void;
  factory?: StateFactory;
}) {
  const { api } = ports;
  const store = (ports.factory ?? createState)(empty);
  let generation: number | null = null;
  let listRead: AbortController | undefined;
  let detailRead: AbortController | undefined;
  let managedRead: AbortController | undefined;
  let selection = 0;
  let intent = 0;
  interface VolumeLane {
    intent: number | null;
    interaction: { lastWrite: number | null } | null;
    busy: boolean;
    pending: number | null;
  }
  const volumes = new Map<string, VolumeLane>();

  function isCurrent(): boolean {
    return generation === api.generation;
  }

  function reset(): void {
    generation = null;
    volumes.clear();
    listRead?.abort();
    listRead = undefined;
    closeManaged();
    changeSelection(null);
    store.update(empty);
  }

  function changeSelection(id: string | null): void {
    const old = store.state.selectedId;
    if (old) endVolume();
    selection++;
    detailRead?.abort();
    detailRead = undefined;
    store.update({
      selectedId: id,
      player: null,
      hasQueueItems: false,
      busy: false,
      error: null,
      volumeIntent: id ? volumes.get(id)?.intent ?? null : null,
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
        ApiResponse<'GET /players'>
      >('/players', {
        signal: read.signal,
      });
      if (read !== listRead || !isCurrent()) return;
      const wanted = store.state.selectedId ?? ports.remembered();
      const id = (players.find((item) => item.id === wanted) ??
        players.find((item) => item.isDefault) ?? players[0])?.id ?? null;
      store.update({ players });
      if (id !== store.state.selectedId) changeSelection(id);
      const managed = store.state.managedId;
      await Promise.all([
        refreshDetail(),
        managed &&
        (players.some((player) => player.id === managed)
          ? refreshManaged()
          : id
          ? showManaged(id)
          : closeManaged()),
      ]);
    } catch (error) {
      if (read === listRead && isCurrent()) store.update({ error });
    } finally {
      if (read === listRead) listRead = undefined;
    }
  }

  async function readPlayer(
    id: string,
    signal?: AbortSignal,
  ): Promise<PlayerDetails> {
    const { data: { player }, url } = await api.request<
      ApiResponse<'GET /players/{id}'>
    >(
      playerPath(id),
      {
        priority: 'interactive',
        signal,
      },
    );
    return player.current
      ? { ...player, current: resolvePlaybackArtwork(player.current, url) }
      : player;
  }

  function closeManaged(): void {
    managedRead?.abort();
    managedRead = undefined;
    store.update({ managedId: null, managed: null, managedError: null });
  }

  function showManaged(id: string): Promise<void> | undefined {
    if (!isCurrent() || store.state.managedId === id) return;
    closeManaged();
    store.update({ managedId: id });
    return refreshManaged();
  }

  async function refreshManaged(): Promise<void> {
    const id = store.state.managedId;
    if (!id || !isCurrent()) return;
    managedRead?.abort();
    const read = managedRead = new AbortController();
    try {
      const managed = await readPlayer(id, read.signal);
      if (read === managedRead && isCurrent()) {
        store.update({ managed, managedError: null });
      }
    } catch (managedError) {
      if (read === managedRead && isCurrent()) store.update({ managedError });
    } finally {
      if (read === managedRead) managedRead = undefined;
    }
  }

  function refreshAffected(ids: readonly string[]): Promise<unknown> {
    const selected = store.state.selectedId;
    const managed = store.state.managedId;
    return Promise.all([
      selected && ids.includes(selected) && refreshDetail(),
      managed && ids.includes(managed) && refreshManaged(),
    ]);
  }

  async function refreshDetail(): Promise<void> {
    const id = store.state.selectedId;
    if (!id || !isCurrent()) return;
    detailRead?.abort();
    const read = detailRead = new AbortController();
    try {
      const player = await readPlayer(id, read.signal);
      if (read !== detailRead || !isCurrent()) return;
      // A stopped player can still have queued media; current alone cannot
      // distinguish that from an empty queue. Only read one record when idle.
      let hasQueueItems = true;
      if (player.current === null) {
        const { data } = await api.request<
          ApiResponse<'GET /players/{id}/queue'>
        >(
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
    current: () => boolean = () => true,
  ): Promise<void> {
    const at = selection;
    function applies(): boolean {
      return isCurrent() && at === selection;
    }
    const { player } = store.state;
    if (!applies() || !player || store.state.busy || !current()) return;
    store.update({ busy: true });
    try {
      await run(player);
    } catch (error) {
      if (applies() && current()) throw error;
    } finally {
      if (applies()) {
        // A conditional edit or transport may fail; read truth, never replay.
        await refreshDetail();
        if (applies()) store.update({ busy: false });
      }
    }
  }

  function idle(signal?: AbortSignal): Promise<void> {
    if (!store.state.busy || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const unsubscribe = store.subscribeKey('busy', (busy) => {
        if (!busy) finish();
      });
      function finish() {
        unsubscribe();
        signal?.removeEventListener('abort', finish);
        resolve();
      }
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  async function ordered(
    run: (player: PlayerDetails, owns: () => boolean) => Promise<unknown>,
    signal?: AbortSignal,
    prepare?: (owns: () => boolean, signal?: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const at = selection;
    const requested = ++intent;
    const owns = () =>
      isCurrent() && at === selection &&
      requested === intent && !signal?.aborted;
    if (store.state.selectedId) {
      ports.onPlaybackIntent?.(store.state.selectedId);
    }
    if (!owns()) return;
    if (prepare) {
      try {
        await prepare(owns, signal);
      } catch (error) {
        if (owns()) throw error;
        return;
      }
    }
    while (store.state.busy && owns()) await idle(signal);
    if (owns()) await write((player) => run(player, owns), owns);
  }

  function command(command: TransportCommand): Promise<void> {
    return ordered(function send(player) {
      return api.request(`${playerPath(player.id)}/${command}`, {
        method: 'POST',
        priority: 'interactive',
      });
    });
  }

  function seek(value: number): Promise<void> {
    return ordered(function send(player) {
      if (!player.capabilities.isSeekable || !Number.isFinite(value)) {
        return Promise.resolve();
      }
      const maximum = player.durationMs > 0
        ? player.durationMs
        : Number.MAX_SAFE_INTEGER;
      const positionMs = Math.round(Math.max(0, Math.min(maximum, value)));
      return api.request(`${playerPath(player.id)}/seek`, {
        method: 'POST',
        priority: 'interactive',
        body: { positionMs },
      });
    });
  }

  function captureEpisodeTarget(
    writeZero: (episode: Episode) => Promise<unknown>,
  ) {
    if (!isCurrent() || !store.state.player) return null;
    const at = selection;
    return (
      episode: Episode,
      signal: AbortSignal,
      ready: EpisodeReady,
    ) => {
      if (at !== selection || !isCurrent()) return Promise.resolve();
      const initial = store.state.player!;
      const current = initial.current;
      const live = current?.kind === 'episode' &&
        current.episode.id === episode.id &&
        (initial.state === 'playing' || initial.state === 'paused');
      let selected: Awaited<ReturnType<EpisodeReady>>;
      return ordered(
        async (player, owns) => {
          if (!owns() || !selected) return;
          if (live) {
            const sameOccurrence = () =>
              owns() &&
              store.state.player?.current?.entryId === current.entryId;
            if (!sameOccurrence()) return;
            await api.request(`${playerPath(player.id)}/seek`, {
              method: 'POST',
              priority: 'interactive',
              body: { positionMs: 0 },
            });
            if (!sameOccurrence()) return;
            await api.request(`${playerPath(player.id)}/play`, {
              method: 'POST',
              priority: 'interactive',
            });
          } else {
            await api.request(`${playerPath(player.id)}/queue/items`, {
              method: 'POST',
              priority: 'interactive',
              body: enqueueBody([{ kind: 'episode', id: episode.id }], {
                where: 'next',
                startPlaying: true,
              }, store.state.player?.queueVersion ?? player.queueVersion),
            });
          }
        },
        signal,
        async (owns) => {
          if (!live) {
            await writeZero(episode);
            if (!owns()) return;
          }
          selected = await ready(signal);
          if (!owns()) selected = undefined;
        },
      );
    };
  }

  function sendPatch(id: string, options: PlayerOptions) {
    return api.request<ApiResponse<'PATCH /players/{id}'>>(playerPath(id), {
      method: 'PATCH',
      priority: 'interactive',
      body: { ...options },
    });
  }

  function setShuffle(isShuffleEnabled: boolean): Promise<void> {
    return write((player) => sendPatch(player.id, { isShuffleEnabled }));
  }

  function setRepeat(repeat: PlayerDetails['repeat']): Promise<void> {
    return write((player) => sendPatch(player.id, { repeat }));
  }

  async function manage(run: () => Promise<unknown>): Promise<void> {
    if (!isCurrent()) return;
    const at = generation;
    await run();
    if (at === generation && isCurrent()) await refreshList();
  }

  function create(name: string): Promise<void> {
    return manage(() =>
      api.request('/players', { method: 'POST', body: { name } })
    );
  }

  function patch(id: string, options: PlayerOptions): Promise<void> {
    return manage(() => sendPatch(id, options));
  }

  function remove(id: string): Promise<void> {
    return manage(() => api.request(playerPath(id), { method: 'DELETE' }));
  }

  function setDefault(id: string): Promise<void> {
    return manage(() =>
      api.request(`${playerPath(id)}/default`, { method: 'POST' })
    );
  }

  function volumeLane(id: string): VolumeLane {
    let lane = volumes.get(id);
    if (!lane) {
      lane = {
        intent: null,
        interaction: null,
        busy: false,
        pending: null,
      };
      volumes.set(id, lane);
    }
    return lane;
  }

  function showVolume(
    id: string,
    lane: VolumeLane,
    intent: number | null,
  ): void {
    lane.intent = intent;
    if (store.state.selectedId === id) store.update({ volumeIntent: intent });
  }

  function beginVolume(): void {
    const { player, volumeIntent } = store.state;
    if (!player || !isCurrent()) return;
    const lane = volumeLane(player.id);
    lane.interaction = { lastWrite: null };
    showVolume(player.id, lane, volumeIntent ?? player.volume);
  }

  function endVolume(id = store.state.selectedId): void {
    const lane = id ? volumes.get(id) : undefined;
    if (!id || !lane) return;
    lane.interaction = null;
    if (!lane.busy) showVolume(id, lane, null);
  }

  async function drainVolume(id: string, lane: VolumeLane): Promise<void> {
    lane.busy = true;
    while (lane.pending !== null && volumes.get(id) === lane && isCurrent()) {
      const volume = lane.pending;
      lane.pending = null;
      try {
        const { data } = await api.request<
          ApiResponse<'PUT /players/{id}/volume'>
        >(
          `${playerPath(id)}/volume`,
          {
            method: 'PUT',
            priority: 'interactive',
            body: { volume },
          },
        );
        const player = store.state.player;
        if (volumes.get(id) === lane && isCurrent() && player?.id === id) {
          store.update({ player: { ...player, volume: data.player.volume } });
        }
      } catch (error) {
        if (
          volumes.get(id) === lane && isCurrent() &&
          store.state.selectedId === id && lane.pending === null
        ) {
          ports.reportError?.(error);
        }
      }
    }
    lane.busy = false;
    if (volumes.get(id) !== lane || !isCurrent()) return;
    if (!lane.interaction) showVolume(id, lane, null);
    if (store.state.selectedId === id) await refreshDetail();
  }

  function applyVolume(value: number, commit: boolean): void {
    const { player } = store.state;
    if (!player || !isCurrent() || !Number.isFinite(value)) return;
    const volume = volumeLevel(value);
    const lane = volumeLane(player.id);
    // A commit, not a preview, can mute linked speakers at unchanged master
    // zero. Only a write from this interaction can satisfy that commitment.
    const explicitZero = commit && volume === 0 &&
      lane.interaction?.lastWrite !== 0;
    if (!explicitZero && volume === (lane.intent ?? player.volume)) return;
    if (lane.interaction) lane.interaction.lastWrite = volume;
    showVolume(player.id, lane, volume);
    lane.pending = volume;
    if (!lane.busy) void drainVolume(player.id, lane);
  }

  function previewVolume(value: number): void {
    applyVolume(value, false);
  }

  function setVolume(value: number): void {
    applyVolume(value, true);
  }

  function enqueue(
    references: readonly QueueReference[],
    options: EnqueueOptions = {},
  ): Promise<void> {
    return write(function send(player) {
      return api.request(`${playerPath(player.id)}/queue/items`, {
        method: 'POST',
        priority: 'interactive',
        body: enqueueBody(references, options, player.queueVersion),
      });
    });
  }

  /** Snapshot the destination before asynchronous catalog expansion. */
  function captureQueueTarget() {
    if (!isCurrent() || !store.state.player) return null;
    const at = selection;
    return function enqueueIfSelected(
      references: readonly QueueReference[],
      options: EnqueueOptions,
      signal?: AbortSignal,
    ): Promise<void> {
      if (!isCurrent() || at !== selection || !store.state.player) {
        throw new Error('The selected player changed. Try again.');
      }
      if (options.startPlaying) {
        return ordered(
          (player) =>
            api.request(`${playerPath(player.id)}/queue/items`, {
              method: 'POST',
              priority: 'interactive',
              body: enqueueBody(references, options, player.queueVersion),
            }),
          signal,
        );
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
    const managed = store.state.managedId;
    if (changes.players?.aspects.includes('list')) {
      void refreshList();
      return;
    }
    if (
      id &&
      (affected(changes.players, id) || affected(changes.queue, id) ||
        changes.speakers || changes.libraries?.aspects.includes('catalog') ||
        podcastPlayerInvalidated(changes.podcasts, store.state.player))
    ) {
      void refreshDetail();
    }
    if (
      managed &&
      (affected(changes.players, managed) || changes.speakers ||
        podcastPlayerInvalidated(changes.podcasts, store.state.managed))
    ) {
      void refreshManaged();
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
    seek,
    setShuffle,
    setRepeat,
    beginVolume,
    previewVolume,
    setVolume,
    endVolume,
    create,
    patch,
    remove,
    setDefault,
    showManaged,
    closeManaged,
    refreshManaged,
    readPlayer,
    refreshDetail,
    refreshAffected,
    enqueue,
    captureQueueTarget,
    captureEpisodeTarget,
    refresh: refreshList,
    dispose,
  };
}
