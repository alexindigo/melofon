import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { SavedQueueSnapshot } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';
import { reconcileSavedOccurrences } from './saved-occurrences.ts';

export interface SavedOccurrence {
  id: string;
  songId: string;
}
export interface SavedSelection {
  entries: SavedOccurrence[];
  currentIndex: number;
  positionMs: number;
}

interface SavedState extends SavedSelection {
  version: number | null;
  loading: boolean;
  writing: boolean;
  error: unknown;
  conflicted: boolean;
}

const empty: SavedState = {
  entries: [],
  currentIndex: 0,
  positionMs: 0,
  version: null,
  loading: false,
  writing: false,
  error: null,
  conflicted: false,
};

export function createSavedQueue(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  factory?: StateFactory;
}) {
  const { api, events } = ports;
  const store = (ports.factory ?? createState)(empty);
  let lifetime: AbortController | undefined;
  let generation: number | undefined;
  let nextId = 0;
  let read: Promise<void> | undefined;
  let pending: Promise<'applied' | 'conflict' | undefined> | undefined;
  let invalidated = false;
  let playbackSelection:
    | (() => { entry: SavedOccurrence; positionMs: number } | undefined)
    | undefined;
  let correction: SavedSelection | undefined;
  // Only a newly discovered correction writes immediately. Failed attempts
  // remain selected, but their retries belong to regular playback saves.
  let correctionDue = false;
  /** Until the queue has been read again after a conflict. */
  let conflicting = false;
  // The last saved bookmark, independent of catalog visibility versions.
  let updatedAtMs: number | null = null;

  function occurrence(songId: string): SavedOccurrence {
    return { id: `saved-${++nextId}`, songId };
  }

  function current(at = lifetime): boolean {
    return !!at && at === lifetime && generation === api.generation;
  }

  function apply(
    reply: SavedQueueSnapshot,
    known: SavedOccurrence[],
    knownIndex: number,
  ) {
    const ids = reply.queue?.songIds ?? [];
    const playing = playbackSelection?.();
    const playingIndex = playing ? known.indexOf(playing.entry) : -1;
    const { entries, visibilityOnly } = reconcileSavedOccurrences(
      known,
      playingIndex < 0 ? knownIndex : playingIndex,
      ids,
      reply.queue?.currentIndex ?? 0,
      occurrence,
    );
    const selected = entries[reply.queue?.currentIndex ?? 0];
    const sameSave = updatedAtMs !== null &&
      reply.queue?.updatedAtMs === updatedAtMs;
    const keepPlaying = sameSave && visibilityOnly && playing &&
      entries.includes(playing.entry) && selected && !known.includes(selected);
    const retained = sameSave && correction
      ? entries.indexOf(correction.entries[correction.currentIndex])
      : -1;
    const selection: SavedSelection = {
      entries,
      currentIndex: keepPlaying
        ? entries.indexOf(playing.entry)
        : retained >= 0
        ? retained
        : reply.queue?.currentIndex ?? 0,
      positionMs: keepPlaying
        ? playing.positionMs
        : retained >= 0
        ? correction!.positionMs
        : reply.queue?.positionMs ?? 0,
    };
    if (retained >= 0) {
      correction = selection;
    } else {
      correction = keepPlaying ? selection : undefined;
      correctionDue = !!keepPlaying;
    }
    updatedAtMs = reply.queue?.updatedAtMs ?? null;
    store.update({
      version: reply.version,
      ...selection,
      error: null,
      // Only the catalog had changed the version, nobody has saved: regular
      // playback saves go on. A later reread can't tell that any more.
      ...(correction || conflicting && sameSave ? { conflicted: false } : {}),
    });
    conflicting = false;
  }

  async function savePlaybackSelection() {
    if (!correction || !correctionDue || pending || read) return;
    const next = correction;
    correctionDue = false;
    await write(next);
  }

  function reset() {
    lifetime?.abort();
    lifetime = undefined;
    pending = read = undefined;
    invalidated = false;
    correction = undefined;
    correctionDue = false;
    conflicting = false;
    updatedAtMs = null;
    store.update(empty);
  }

  function refresh(): Promise<void> {
    const at = lifetime;
    if (!current(at)) return Promise.resolve();
    if (pending || read) {
      invalidated = true;
      return read ?? pending!.then(() => {});
    }
    return read = load(at!);
  }

  async function load(at: AbortController) {
    do {
      invalidated = false;
      store.update({ loading: true });
      try {
        const { data } = await api.request<ApiResponse<'GET /me/queue'>>(
          '/me/queue',
          { signal: at.signal },
        );
        if (current(at) && data.version >= (store.state.version ?? 0)) {
          apply(data, store.state.entries, store.state.currentIndex);
        }
      } catch (error) {
        if (current(at)) store.update({ error });
      }
    } while (current(at) && invalidated && !correctionDue);
    if (current(at)) {
      read = undefined;
      store.update({ loading: false });
      await savePlaybackSelection();
    }
  }

  function start(): Promise<void> {
    if (current()) return read ?? Promise.resolve();
    reset();
    lifetime = new AbortController();
    generation = api.generation;
    return refresh();
  }

  function write(
    next: SavedSelection,
    keepalive = false,
  ): Promise<'applied' | 'conflict' | undefined> {
    const { version } = store.state;
    const at = lifetime;
    if (!current(at) || version === null || pending || read) {
      return Promise.resolve(undefined);
    }
    return pending = save(next, version, at!, keepalive);
  }

  async function save(
    next: SavedSelection,
    version: number,
    at: AbortController,
    keepalive: boolean,
  ) {
    store.update({ writing: true, conflicted: false, error: null });
    let conflict = false;
    try {
      const { data } = await api.request<ApiResponse<'PUT /me/queue'>>(
        '/me/queue',
        {
          method: 'PUT',
          priority: 'interactive',
          signal: at.signal,
          keepalive,
          body: {
            songIds: next.entries.map((entry) => entry.songId),
            currentIndex: next.currentIndex,
            positionMs: Math.max(0, Math.round(next.positionMs)),
            expectedVersion: version,
          },
        },
      );
      if (current(at)) {
        correction = undefined;
        correctionDue = false;
        apply(data, next.entries, next.currentIndex);
        return 'applied' as const;
      }
    } catch (error) {
      if (!current(at)) return;
      conflict = error instanceof ApiError && error.code === 'queue_conflict';
      conflicting = conflict;
      store.update({ conflicted: conflict, error: conflict ? null : error });
      if (!conflict) throw error;
    } finally {
      if (current(at)) {
        pending = undefined;
        if (invalidated || conflict) await refresh();
        if (current(at) && !pending) store.update({ writing: false });
        if (current(at)) await savePlaybackSelection();
      }
    }
    if (conflict && current(at)) return 'conflict' as const;
  }

  /** Runs without anybody in between as soon as nothing is saved or read. */
  async function next<T>(run: () => Promise<T> | undefined) {
    while (pending || read) await (pending ?? read)?.catch(() => {});
    return await run();
  }

  const unsubscribe = events.onChanged((changes) => {
    if (changes['saved-queue']) void refresh().catch(() => {});
  });
  const disconnect = events.onReconnect(() => void refresh().catch(() => {}));
  return {
    get state() {
      return store.state;
    },
    subscribeKey: store.subscribeKey,
    start,
    reset,
    refresh,
    occurrence,
    /** Playback supplies its own active occurrence and clock; paused readers
     * leave this undefined and restore the server's bookmark normally. */
    followPlayback(read: NonNullable<typeof playbackSelection>) {
      playbackSelection = read;
    },
    write,
    get busy() {
      return !!(pending || read);
    },
    next,
    idle: () => next<void>(() => undefined),
    dispose() {
      reset();
      unsubscribe();
      disconnect();
    },
  };
}
