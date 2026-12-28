import type { Episode, Podcast } from '../protocol/types.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';

export type EpisodeReady = (
  signal: AbortSignal,
) => Promise<{ episode: Episode; fresh: boolean } | undefined>;

export interface EpisodeDestination {
  id: string;
  play(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
    signal: AbortSignal,
    fresh?: boolean,
  ): Promise<void>;
  startOver?(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
    signal: AbortSignal,
    ready: EpisodeReady,
  ): Promise<void>;
}

/** An intent belongs to a player and this page lifetime, never to a download.
 * The download may finish after the intent is withdrawn, but cannot start it. */
export function createEpisodePlayback(ports: {
  capture(): EpisodeDestination | null;
  download(id: string, signal: AbortSignal): Promise<void>;
  remove?(id: string, signal: AbortSignal): Promise<void>;
  read(id: string, signal: AbortSignal): Promise<Episode>;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  reportError(error: unknown): void;
  factory?: StateFactory;
}) {
  interface Pending {
    episode: Episode;
    podcast: Pick<Podcast, 'id' | 'title'>;
    target: EpisodeDestination;
    controller: AbortController;
    waiting: boolean;
    reading: boolean;
    dirty: boolean;
    handedOff?: boolean;
    ready?: (
      selection: { episode: Episode; fresh: boolean } | undefined,
    ) => void;
  }
  const pending = new Map<string, Pending>();
  const admissions = new Map<string, Set<Promise<void>>>();
  const removals = new Map<string, Promise<void>>();
  const store = (ports.factory ?? createState)({ episodes: new Set<string>() });

  function downloadAdmission(id: string) {
    // Download lifetime is independent of the player's replaceable Play intent.
    const request = ports.download(id, new AbortController().signal);
    const requests = admissions.get(id) ?? new Set<Promise<void>>();
    admissions.set(id, requests);
    requests.add(request);
    function retire() {
      requests.delete(request);
      if (requests.size === 0) admissions.delete(id);
    }
    void request.then(retire, retire);
    return request;
  }
  function publish() {
    store.update({
      episodes: new Set(
        [...pending.values()].filter((operation) => !operation.handedOff)
          .map(({ episode }) => episode.id),
      ),
    });
  }
  function owns(operation: Pending) {
    return pending.get(operation.target.id) === operation &&
      !operation.controller.signal.aborted;
  }
  function cancelPlayer(id: string) {
    const operation = pending.get(id);
    if (!operation) return;
    pending.delete(id);
    operation.controller.abort();
    operation.ready?.(undefined);
    publish();
  }
  function cancelEpisode(id: string) {
    for (const operation of pending.values()) {
      if (operation.episode.id === id) {
        cancelPlayer(operation.target.id);
      }
    }
    // A DELETE must follow the POST's acknowledgement, not race its admission.
    return Promise.allSettled([...(admissions.get(id) ?? [])]).then(() => {});
  }
  function reset() {
    for (const id of pending.keys()) cancelPlayer(id);
  }
  function remove(id: string, signal: AbortSignal) {
    const existing = removals.get(id);
    if (existing) return existing;
    const barrier = cancelEpisode(id);
    const request = barrier.then(() => {
      signal.throwIfAborted();
      if (!ports.remove) throw new Error('Episode removal is unavailable.');
      return ports.remove(id, signal);
    });
    removals.set(id, request);
    function retire() {
      if (removals.get(id) === request) removals.delete(id);
    }
    void request.then(retire, retire);
    return request;
  }
  async function start(operation: Pending, episode: Episode, fresh = false) {
    if (!owns(operation)) return;
    // Hand off before the player's own Play notification. That notification
    // withdraws older waiting intents, never the play which is being published.
    pending.delete(operation.target.id);
    operation.handedOff = true;
    operation.waiting = false;
    publish();
    if (operation.ready) {
      pending.set(operation.target.id, operation);
      operation.ready({ episode, fresh });
      return;
    }
    try {
      const command = operation.target.play(
        episode,
        operation.podcast,
        operation.controller.signal,
        fresh,
      );
      // Keep preparation cancellable after its synchronous intent notification.
      // A later removal/Pause can withdraw it without cancelling its own Play.
      if (!operation.controller.signal.aborted) {
        pending.set(operation.target.id, operation);
      }
      await command;
    } catch (error) {
      if (!operation.controller.signal.aborted) ports.reportError(error);
    } finally {
      if (owns(operation)) {
        pending.delete(operation.target.id);
        publish();
      }
    }
  }
  async function refresh(operation: Pending) {
    if (!owns(operation) || !operation.waiting) return;
    if (operation.reading) {
      operation.dirty = true;
      return;
    }
    operation.reading = true;
    try {
      do {
        operation.dirty = false;
        const episode = await ports.read(
          operation.episode.id,
          operation.controller.signal,
        );
        if (!owns(operation)) return;
        if (episode.streamUrl) {
          await start(operation, episode, true);
          return;
        }
        if (episode.status !== 'downloading') {
          cancelPlayer(operation.target.id);
          if (episode.status === 'error') {
            ports.reportError(new Error('The episode download failed.'));
          }
          return;
        }
      } while (operation.dirty && owns(operation));
    } catch (error) {
      if (owns(operation)) {
        cancelPlayer(operation.target.id);
        ports.reportError(error);
      }
    } finally {
      operation.reading = false;
    }
  }
  async function play(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
  ) {
    const target = ports.capture();
    if (!target) {
      ports.reportError(new Error('Choose an available player first.'));
      return;
    }
    cancelPlayer(target.id);
    const operation: Pending = {
      episode,
      podcast,
      target,
      controller: new AbortController(),
      waiting: false,
      reading: false,
      dirty: false,
    };
    pending.set(target.id, operation);
    publish();
    await prepare(operation, removals.get(episode.id));
  }
  async function prepare(operation: Pending, removal?: Promise<void>) {
    let episode = operation.episode;
    try {
      if (!owns(operation)) return;
      if (removal) {
        await removal;
        if (!owns(operation)) return;
        episode = await ports.read(episode.id, operation.controller.signal);
        if (!owns(operation)) return;
      }
      if (episode.streamUrl) {
        await start(operation, episode, !!removal);
        return;
      }
      if (episode.status !== 'downloading') {
        // Withdrawing Play does not cancel the download. Its API/session owner
        // still owns this request until it is acknowledged.
        await downloadAdmission(episode.id);
      }
      if (!owns(operation)) return;
      operation.waiting = true;
      await refresh(operation);
    } catch (error) {
      if (owns(operation)) {
        cancelPlayer(operation.target.id);
        ports.reportError(error);
      } else if (!operation.controller.signal.aborted) {
        ports.reportError(error);
      }
    }
  }
  async function startOver(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
    signal: AbortSignal,
  ) {
    const target = ports.capture();
    if (!target?.startOver) {
      ports.reportError(new Error('Choose an available player first.'));
      return;
    }
    cancelPlayer(target.id);
    // Capture a removal already in flight even if zero's receipt outlasts it.
    const removal = removals.get(episode.id);
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    const operation: Pending = {
      episode,
      podcast,
      target,
      controller,
      waiting: false,
      reading: false,
      dirty: false,
    };
    const abort = () => {
      if (owns(operation)) cancelPlayer(target.id);
    };
    combined.addEventListener('abort', abort, { once: true });
    try {
      const command = target.startOver(
        episode,
        podcast,
        combined,
        (ownedSignal) => {
          if (combined.aborted || ownedSignal.aborted) {
            return Promise.resolve(undefined);
          }
          return new Promise((resolve) => {
            operation.ready = resolve;
            // The owner's intent notification has already run, so cannot
            // withdraw its own readiness handoff.
            pending.set(target.id, operation);
            publish();
            void prepare(operation, removal ?? removals.get(episode.id));
          });
        },
      );
      // Admission notifies the player synchronously. Register its lifetime
      // after that notification, before its first asynchronous continuation,
      // so a newer download-first Play can withdraw even a held zero write.
      if (!operation.handedOff && !combined.aborted) {
        pending.set(target.id, operation);
        publish();
      }
      await command;
    } catch (error) {
      if (!combined.aborted) ports.reportError(error);
    } finally {
      combined.removeEventListener('abort', abort);
      if (owns(operation)) cancelPlayer(target.id);
    }
  }
  function refreshWaiting() {
    for (const operation of pending.values()) void refresh(operation);
  }
  const unwatch = ports.events.onChanged((changes) => {
    for (const operation of pending.values()) {
      const episodes = changes['podcast-episodes'];
      const podcasts = changes.podcasts;
      if (
        episodes?.ids === '*' ||
        episodes?.ids.includes(operation.episode.id) ||
        podcasts?.ids === '*' ||
        podcasts?.ids.includes(operation.podcast.id)
      ) void refresh(operation);
    }
  });
  const reconnect = ports.events.onReconnect(refreshWaiting);
  return {
    get state() {
      return store.state;
    },
    play,
    startOver,
    remove,
    cancelEpisode,
    cancelPlayer,
    reset,
    dispose() {
      reset();
      unwatch();
      reconnect();
    },
  };
}
