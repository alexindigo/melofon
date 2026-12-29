import { ApiError } from '../protocol/errors.ts';
import type { AudioPort, PlaybackChannel } from '../protocol/local-playback.ts';
import type {
  Enqueue,
  MediaReference,
  PlaybackDetails,
  PlaybackQueue,
  PlaybackTarget,
  TransportCommand,
} from '../protocol/playback.ts';
import type {
  Episode,
  PlaybackSong,
  PlaybackState,
  Podcast,
  QueueItem,
  RadioStation,
  Song,
} from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { Clock } from './events.ts';
import type { EpisodeReady } from './episode-playback.ts';
import type {
  createEpisodeProgress,
  EpisodeProgressRun,
} from './episode-progress.ts';
import {
  createPlaybackFocus,
  createPlaybackLeadership,
  type createPlaybackReporter,
} from './playback-reporter.ts';
import { browserRadioUnavailable, type Radio } from './radio.ts';
import type {
  createSavedQueue,
  SavedOccurrence,
  SavedSelection,
} from './saved-queue.ts';
import { createState, type StateFactory } from './state.ts';

export const localPlayerId = 'this-browser';
const pageSize = 50;
type ShuffleProgress = { history: readonly string[]; visited: Set<string> };
type Navigation = { next: SavedOccurrence; progress?: ShuffleProgress };
const emptyPlayer: PlaybackDetails = {
  id: localPlayerId,
  current: null,
  state: 'stopped',
  positionMs: 0,
  positionAtMs: 0,
  durationMs: 0,
  repeat: 'off',
  isShuffleEnabled: false,
  shuffleMethod: 'random',
  volume: 100,
  capabilities: { isSeekable: false, isLive: false },
};

export type ReplayGainMode = 'off' | 'track' | 'album';

export function episodePlaybackFailure(error: unknown): unknown {
  return error instanceof Error && error.name === 'NotAllowedError'
    ? new Error(
      'The episode is ready. Press Play to start it in this browser.',
      {
        cause: error,
      },
    )
    : error;
}

export function replayGain(song: Song, mode: ReplayGainMode): number {
  const metadata = song.metadata;
  if (!metadata || mode === 'off') return 1;
  const album = mode === 'album' && metadata.albumGain !== null;
  const db = album ? metadata.albumGain : metadata.trackGain;
  const peak = album ? metadata.albumPeak : metadata.trackPeak;
  const gain = 10 ** ((db ?? 0) / 20);
  return Math.min(
    Number.isFinite(gain) ? gain : 1,
    peak && peak > 0 ? 1 / peak : Infinity,
  );
}

function placeholder(songId: string): PlaybackSong {
  return {
    id: songId,
    label: 'Loading track',
    title: null,
    artistId: null,
    artistName: null,
    artistLabel: '',
    albumId: null,
    albumName: null,
    albumLabel: null,
    durationMs: null,
    hlsUrl: null,
    isVideo: false,
    streamUrl: '',
  };
}

function streamDurationMs(
  headers: Headers,
  catalogMs: number | null,
  direct: boolean,
) {
  const sourceMs = Number(headers.get('X-Content-Duration')) * 1000;
  const knownSourceMs = Number.isFinite(sourceMs) && sourceMs > 0
    ? sourceMs
    : 0;
  // The encoder uses the source duration, not the catalog duration, to
  // decide whether a rounded startMs produces an empty response.
  return direct ? catalogMs || knownSourceMs : knownSourceMs || catalogMs || 0;
}

export function createLocalPlayer(ports: {
  api: ApiClient;
  saved: ReturnType<typeof createSavedQueue>;
  reporter: ReturnType<typeof createPlaybackReporter>;
  progress: ReturnType<typeof createEpisodeProgress>;
  audio: AudioPort;
  radioStream: Radio['stream'];
  supportsAudio(mime: string): boolean;
  clock: Clock;
  channel(account: string): PlaybackChannel;
  tabId: string;
  onVideoLost?(): void;
  onPlaybackIntent?(id: string): void;
  capabilitiesReady(): Promise<void>;
  readSong(id: string, signal: AbortSignal): Promise<Song>;
  resolveReferences(
    references: readonly MediaReference[],
    signal: AbortSignal,
  ): Promise<string[]>;
  gainMode(): ReplayGainMode;
  random(): number;
  reportError(error: unknown, retry?: () => Promise<void>): void;
  factory?: StateFactory;
}) {
  const { audio, saved, reporter, api, clock } = ports;
  const factory = ports.factory ?? createState;
  const store = factory({
    player: null as PlaybackDetails | null,
    busy: false,
  });
  const view = factory({
    visible: false,
    limit: pageSize,
    dragging: null as string | null,
    songs: new Map<string, Song>(),
  });
  let lifetime: AbortController | undefined;
  let generation: number | undefined;
  let leadership: ReturnType<typeof createPlaybackLeadership> | undefined;
  type Focus = ReturnType<ReturnType<typeof createPlaybackFocus>['source']>;
  let election: Focus | undefined;
  let provisionalClaim: object | undefined;
  let video: Focus | undefined;
  let reported = false;
  let active: SavedOccurrence | undefined;
  // Standalone media temporarily owns audio, never the saved song selection.
  type StandaloneSource =
    | { kind: 'station'; station: RadioStation }
    | {
      kind: 'episode';
      episode: Episode;
      podcast: Pick<Podcast, 'id' | 'title'>;
    };
  /** `sought`: an episode was sought before it was ever heard. */
  let alone: { source: StandaloneSource; sought?: boolean } | undefined;
  let media: { url: string; direct: boolean; offset: number } | undefined;
  let operation: AbortController | undefined;
  let preparation: AbortController | undefined;
  type Startup = {
    positionMs: number;
    revision: number;
    /** The revision which the audio already has. */
    applied: number;
    owns(): boolean;
  };
  let startup: Startup | undefined;
  let intent = 0;
  let reads = new Map<string, Promise<Song>>();
  let cancelSave: (() => void) | undefined;
  let episodeRun: EpisodeProgressRun | undefined;
  let shuffle: ShuffleProgress = { history: [], visited: new Set() };

  function applies(at = lifetime) {
    return !!at && at === lifetime && generation === api.generation;
  }
  function update(patch: Partial<PlaybackDetails>) {
    store.update({
      player: { ...(store.state.player ?? emptyPlayer), ...patch },
    });
  }
  function attachSong(entry: SavedOccurrence, song: PlaybackSong) {
    update({
      current: { kind: 'song', song, entryId: entry.id, playbackRate: 1 },
      durationMs: song.durationMs ?? 0,
    });
  }
  function song(id: string): Promise<Song> {
    const cached = view.state.songs.get(id);
    if (cached) return Promise.resolve(cached);
    const pending = reads.get(id);
    if (pending) return pending;
    const at = lifetime!;
    const cache = reads;
    const read = ports.readSong(id, at.signal).then((value) => {
      if (!applies(at) || cache !== reads) {
        throw new DOMException('Song facts changed', 'AbortError');
      }
      view.update({ songs: new Map(view.state.songs).set(id, value) });
      if (!alone && active?.songId === id) {
        if (!media) {
          attachSong(active, value);
        } else {
          update({
            current: {
              kind: 'song',
              song: value,
              entryId: active.id,
              playbackRate: 1,
            },
          });
        }
      }
      return value;
    }).finally(() => cache.delete(id));
    reads.set(id, read);
    return read;
  }
  function hydrate() {
    if (!view.state.visible || !applies()) return;
    const { entries, currentIndex } = saved.state;
    const start = store.state.player?.isShuffleEnabled ? 0 : currentIndex + 1;
    for (const entry of entries.slice(start, start + view.state.limit)) {
      void song(entry.songId).catch(() => {});
    }
  }
  function invalidateSongs() {
    if (!applies()) return;
    reads = new Map();
    view.update({ songs: new Map() });
    if (active && !alone) {
      const entry = active;
      const cache = reads;
      void song(entry.songId).catch((error) => {
        if (
          cache === reads && active === entry && !alone && !media &&
          error instanceof ApiError &&
          error.status === 404
        ) attachSong(entry, placeholder(entry.songId));
      });
    }
    hydrate();
  }
  function position(): number {
    if (alone?.source.kind === 'station') return 0;
    const value = media
      ? media.offset + audio.position()
      : store.state.player?.positionMs ?? 0;
    const duration = store.state.player?.durationMs;
    return Math.max(0, duration ? Math.min(duration, value) : value);
  }
  /** The place to save. A seek during a start counts before the audio has it. */
  function newestPosition(): number {
    return startup && startup.revision !== startup.applied
      ? seekPosition(startup.positionMs)
      : position();
  }
  function persist(
    critical = false,
    keepalive = false,
    ownsHandoff?: () => boolean,
  ) {
    if (alone) return Promise.resolve();
    const entry = active;
    const at = lifetime;
    const requested = intent;
    const positionMs = newestPosition();
    function savePosition() {
      const selection = saved.state;
      if (
        !entry || selection.entries[selection.currentIndex] !== entry ||
        !applies(at) || (requested !== intent && !ownsHandoff?.()) ||
        selection.conflicted
      ) return Promise.resolve();
      return saved.write({ ...selection, positionMs }, keepalive).then(
        () => {},
      );
    }
    // An ordinary tick can be skipped. A pause/exit captures its position now
    // and waits for the in-flight version, never replaying after a conflict.
    return critical && saved.busy
      ? saved.idle().then(savePosition)
      : savePosition();
  }
  function scheduleSave() {
    cancelSave?.();
    cancelSave = clock.after(15_000, () => {
      if (store.state.player?.state !== 'playing' || !election?.held) return;
      void persist().catch(ports.reportError);
      scheduleSave();
    });
  }
  function report(state: Exclude<PlaybackState, 'stopped'>) {
    if (!alone && active && election?.held && applies()) {
      reported = true;
      void reporter.report(active.songId, state, position);
    }
  }
  /** A canceled start leaves the player at the place which was sought last. */
  function endStartup() {
    const start = startup;
    startup = undefined;
    if (!start || start.revision === start.applied) return;
    positionStream(seekPosition(start.positionMs));
    update({ positionMs: position() });
    if (alone?.source.kind === 'episode') episodeRun?.seek(position());
  }
  function cancelRead() {
    operation?.abort();
    operation = undefined;
    endStartup();
    preparation?.abort();
    preparation = undefined;
  }
  function cancelOperation() {
    cancelRead();
    cancelSave?.();
    cancelSave = undefined;
  }
  function stop(keepalive = false, preserveEpisode = false) {
    cancelOperation();
    if (!preserveEpisode) {
      episodeRun?.takeover();
      episodeRun = undefined;
    }
    const at = position();
    audio.clear();
    media = undefined;
    if (store.state.player) update({ state: 'stopped', positionMs: at });
    if (!reported) return Promise.resolve();
    reported = false;
    return reporter.stop(at, keepalive);
  }
  function showSavedSong(positionMs: number) {
    if (active) {
      const id = active.songId;
      attachSong(active, view.state.songs.get(id) ?? placeholder(id));
      void song(id).catch(() => {});
    } else update({ current: null, durationMs: 0 });
    update({
      positionMs,
      capabilities: { isSeekable: !!active, isLive: false },
    });
  }
  function adopt(restorePosition: boolean) {
    if (!applies()) return;
    const { entries, currentIndex, positionMs } = saved.state;
    const entry = entries[currentIndex];
    if (alone) {
      active = entry;
    } else if (entry !== active) {
      void stop();
      active = entry;
      showSavedSong(positionMs);
    } else if (restorePosition && !media && !operation) update({ positionMs });
    hydrate();
  }
  saved.subscribeKey('version', () => adopt(true));
  saved.subscribeKey('conflicted', (value) => {
    if (value) queue.cancelDrag();
  });
  saved.followPlayback(() => {
    const state = store.state.player?.state;
    return applies() && !alone && active && election?.held &&
        (state === 'playing' || state === 'starting')
      ? { entry: active, positionMs: position() }
      : undefined;
  });

  function reset() {
    ports.progress.reset();
    lifetime?.abort();
    lifetime = undefined;
    leadership?.close();
    leadership = undefined;
    election = undefined;
    provisionalClaim = undefined;
    video = undefined;
    void stop();
    audio.prepareGain(false);
    reporter.reset();
    saved.reset();
    active = undefined;
    alone = undefined;
    reads = new Map();
    shuffle = { history: [], visited: new Set() };
    view.update({
      visible: false,
      dragging: null,
      limit: pageSize,
      songs: new Map(),
    });
    store.update({ player: null, busy: false });
  }
  function start(account: string) {
    if (applies()) return;
    reset();
    lifetime = new AbortController();
    generation = api.generation;
    leadership = createPlaybackLeadership(
      ports.channel(account),
      ports.tabId,
      clock,
      () => focus.lose(),
    );
    const focus = createPlaybackFocus(leadership);
    election = focus.source(() => {
      provisionalClaim = undefined;
      intent++;
      const persistence = persist(true, true);
      void persistence.catch(ports.reportError);
      void stop(true);
    });
    video = focus.source(() => ports.onVideoLost?.());
    audio.volume(emptyPlayer.volume);
    update(emptyPlayer);
    void saved.start();
  }

  function isIntent(at: typeof lifetime, requested: number) {
    return applies(at) && intent === requested;
  }
  function releaseAudio() {
    provisionalClaim = undefined;
    election?.release();
  }
  async function withAudioClaim(
    at: typeof lifetime,
    requested: number,
    action: (owns: () => boolean) => Promise<void>,
    signal?: AbortSignal,
  ) {
    const source = election;
    if (!source || !isIntent(at, requested) || signal?.aborted) return;
    const ticket = {};
    // Existing playback keeps its claim. Otherwise the latest audio attempt
    // is responsible for releasing it until play() takes ownership.
    const temporary = !source.held || !!provisionalClaim;
    if (temporary) provisionalClaim = ticket;
    function current() {
      return isIntent(at, requested) && !signal?.aborted &&
        (!temporary || provisionalClaim === ticket);
    }
    function owns() {
      return current() && !!source?.held;
    }
    try {
      const held = await source.acquire(current);
      if (!current()) return;
      if (!held) {
        if (video?.held) return;
        throw new Error('This browser is already playing in another tab.');
      }
      if (owns()) await action(owns);
    } finally {
      if (provisionalClaim === ticket) releaseAudio();
    }
  }

  function loadStream(positionMs: number) {
    if (!media) return;
    const url = new URL(media.url);
    media.offset = media.direct ? 0 : Math.floor(positionMs / 1000) * 1000;
    if (media.offset > 0) url.searchParams.set('startMs', String(media.offset));
    audio.load(url.href, media.direct ? positionMs : 0);
  }

  function seekPosition(request: number) {
    const duration = store.state.player?.durationMs || Infinity;
    return Math.max(0, Math.min(request, duration - 1));
  }
  function positionStream(target: number, load = false) {
    if (!media) update({ positionMs: target });
    else if (load || !media.direct) loadStream(target);
    else audio.seek(target);
  }
  /** If somebody else pauses the audio, a pending play() fails as well. */
  async function playAudio(owns: () => boolean) {
    try {
      await audio.play();
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) throw error;
      if (owns()) pauseOutside();
    }
  }
  async function playStartup(start: Startup, load: boolean) {
    while (start.owns()) {
      const revision = start.revision;
      if (load || revision !== start.applied) {
        const duration = store.state.player?.durationMs;
        const target = revision === 0 && duration &&
            start.positionMs >= duration
          ? 0
          : seekPosition(start.positionMs);
        positionStream(target, load);
        update({ positionMs: position() });
      }
      load = false;
      start.applied = revision;
      await playAudio(start.owns);
      if (revision === start.revision) return;
    }
  }

  async function play(selectedPosition?: number) {
    const at = lifetime;
    if (!active || !applies(at) || !election?.held) return;
    if (alone) {
      void stop();
      alone = undefined;
      showSavedSong(saved.state.positionMs);
    }
    const entry = active;
    const read = new AbortController();
    operation?.abort();
    operation = read;
    provisionalClaim = undefined;
    function owns() {
      return applies(at) && !!election?.held && active === entry &&
        operation === read;
    }
    const start = startup = {
      positionMs: selectedPosition ?? position(),
      revision: 0,
      applied: 0,
      owns,
    };
    try {
      update({ state: 'starting' });
      report('starting');
      const load = !media;
      if (!media) {
        await ports.capabilitiesReady();
        if (!owns()) return;
        const head = await api.request(
          `/songs/${encodeURIComponent(entry.songId)}/stream`,
          {
            method: 'HEAD',
            priority: 'interactive',
            signal: read.signal,
          },
        );
        // Restore warms the song read. Commit only facts from the current
        // catalog epoch, even if it changed while HEAD was in flight.
        let track: Song;
        while (true) {
          if (!owns()) return;
          const cache = reads;
          try {
            track = await song(entry.songId);
          } catch (error) {
            if (cache !== reads) continue;
            throw error;
          }
          if (cache === reads) break;
        }
        if (!owns()) return;
        const direct = head.headers.get('Accept-Ranges') === 'bytes';
        const durationMs = streamDurationMs(
          head.headers,
          track.durationMs,
          direct,
        );
        media = {
          url: head.url,
          direct,
          offset: 0,
        };
        audio.gain(replayGain(track, ports.gainMode()));
        update({ durationMs });
      }
      await playStartup(start, load);
      if (!owns()) return;
      showPlaying();
    } catch (error) {
      if (owns()) {
        void stop();
        releaseAudio();
        throw error;
      }
    } finally {
      if (operation === read) operation = undefined;
      if (startup === start) startup = undefined;
    }
  }

  async function playLive(station: RadioStation) {
    const at = lifetime;
    const requested = ++intent;
    await withAudioClaim(at, requested, async () => {
      const handoff = alone ??
        { source: { kind: 'station' as const, station } };
      // Retire the song position with the current live selection, not with
      // an individual station attempt (which Pause can cancel immediately).
      if (media && !alone) {
        void persist(true, false, () => alone === handoff).catch(
          ports.reportError,
        );
      }
      void stop();
      handoff.source = { kind: 'station', station };
      alone = handoff;
      audio.prepareGain(false);
      const read = operation = new AbortController();
      provisionalClaim = undefined;
      const owns = () =>
        isIntent(at, requested) && !!election?.held &&
        operation === read;
      try {
        update({
          current: {
            kind: 'station',
            entryId: `station-${station.id}`,
            playbackRate: 1,
            media: {
              title: station.name,
              artistName: null,
              durationMs: null,
              mode: 'live',
              isSeekable: false,
              streamTitle: null,
            },
          },
          durationMs: 0,
          positionMs: 0,
          capabilities: { isSeekable: false, isLive: true },
          state: 'starting',
        });
        const { url, contentType } = await ports.radioStream(
          station.id,
          read.signal,
        );
        if (!owns()) return;
        if (!ports.supportsAudio(contentType)) {
          throw new Error(browserRadioUnavailable);
        }
        audio.load(url, 0);
        try {
          await playAudio(owns);
        } catch (error) {
          throw new Error(browserRadioUnavailable, { cause: error });
        }
        if (owns()) showPlaying();
      } catch (error) {
        if (owns()) {
          void stop();
          releaseAudio();
          throw error;
        }
      } finally {
        if (operation === read) operation = undefined;
      }
    });
  }

  async function playEpisode(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
    positionMs = 0,
    resume = false,
    signal?: AbortSignal,
  ) {
    if (!episode.streamUrl) {
      throw new Error('The episode has no downloaded copy.');
    }
    const at = lifetime;
    const requested = ++intent;
    await withAudioClaim(at, requested, async () => {
      const handoff: typeof alone = alone ?? {
        source: { kind: 'episode' as const, episode, podcast },
      };
      if (media && !alone) {
        void persist(true, false, () => alone === handoff).catch(
          ports.reportError,
        );
      }
      void stop(false, resume);
      handoff.source = { kind: 'episode', episode, podcast };
      if (!resume) handoff.sought = false;
      alone = handoff;
      audio.prepareGain(false);
      const read = operation = new AbortController();
      provisionalClaim = undefined;
      const owns = () =>
        isIntent(at, requested) && !signal?.aborted && !!election?.held &&
        operation === read;
      const start = startup = {
        positionMs,
        revision: 0,
        applied: 0,
        owns,
      };
      function cancelPreparation() {
        if (isIntent(at, requested) && operation === read) {
          void stop();
          releaseAudio();
        }
      }
      signal?.addEventListener('abort', cancelPreparation, { once: true });
      try {
        update({
          current: {
            kind: 'episode',
            entryId: `episode-${episode.id}`,
            playbackRate: 1,
            episode: {
              id: episode.id,
              title: episode.title,
              podcastId: podcast.id,
              podcastTitle: podcast.title,
              durationMs: episode.durationMs,
              artwork: episode.artwork,
            },
          },
          durationMs: episode.durationMs ?? 0,
          positionMs,
          capabilities: { isLive: false, isSeekable: true },
          state: 'starting',
        });
        await ports.capabilitiesReady();
        if (!owns()) return;
        const head = await api.request(episode.streamUrl!, {
          method: 'HEAD',
          priority: 'interactive',
          signal: signal ? AbortSignal.any([signal, read.signal]) : read.signal,
        });
        if (!owns()) return;
        const direct = head.headers.get('Accept-Ranges') === 'bytes';
        const durationMs = streamDurationMs(
          head.headers,
          episode.durationMs,
          direct,
        );
        media = { url: head.url, direct, offset: 0 };
        update({ durationMs });
        try {
          await playStartup(start, true);
        } catch (error) {
          throw episodePlaybackFailure(error);
        }
        if (owns()) showPlaying();
      } catch (error) {
        if (owns()) {
          void stop();
          releaseAudio();
          throw error;
        }
      } finally {
        signal?.removeEventListener('abort', cancelPreparation);
        if (operation === read) operation = undefined;
        if (startup === start) startup = undefined;
      }
    }, signal);
  }

  /** The audio is heard: after a start, or because the browser went on. */
  function showPlaying() {
    update({ state: 'playing' });
    const source = alone?.source;
    if (source?.kind === 'station') return;
    if (source?.kind === 'episode') {
      if (!episodeRun) {
        episodeRun = ports.progress.start(
          source.episode,
          position(),
          newestPosition,
        );
        if (alone?.sought) {
          alone.sought = false;
          episodeRun.sought();
        }
      }
      episodeRun.playing();
      return;
    }
    if (active && store.state.player?.isShuffleEnabled) {
      shuffle.visited.add(active.id);
    }
    report('playing');
    scheduleSave();
  }

  /** A call, another app or the headphones count like the person's Pause. */
  function pauseOutside() {
    const state = store.state.player?.state;
    if (state === 'playing' && alone?.source.kind === 'station') {
      // Keep the stream: the browser may go on with it by itself.
      intent++;
      update({ state: 'paused' });
      releaseAudio();
    } else if (state === 'playing' || state === 'starting') {
      void command('pause').catch(ports.reportError);
    } else {
      // It was about to go on, see playOutside.
      intent++;
      releaseAudio();
    }
  }
  /** The browser goes on after a call. Another tab may hold the audio now.
   * This is nobody's choice, so it doesn't cancel what the person chose. */
  async function playOutside() {
    const at = lifetime;
    const requested = intent;
    let heard = false;
    try {
      if (
        store.state.player?.state === 'paused' &&
        (media || alone?.source.kind === 'station')
      ) {
        await withAudioClaim(at, requested, () => {
          provisionalClaim = undefined;
          heard = true;
          showPlaying();
          return Promise.resolve();
        });
      }
    } catch { /* Another tab plays: this one stays paused. */ }
    if (!heard && isIntent(at, requested)) audio.pause();
  }

  function prepareGain() {
    audio.prepareGain(ports.gainMode() !== 'off');
  }
  function pause() {
    intent++;
    if (alone?.source.kind === 'station') {
      void stop();
      update({ state: 'paused' });
      releaseAudio();
      return Promise.resolve();
    }
    if (alone?.source.kind === 'episode') {
      cancelOperation();
      const at = position();
      episodeRun?.pause();
      audio.pause();
      update({ state: 'paused', positionMs: at });
      releaseAudio();
      return Promise.resolve();
    }
    cancelOperation();
    if (!election?.held || provisionalClaim) {
      releaseAudio();
      return Promise.resolve();
    }
    audio.pause();
    update({ state: 'paused', positionMs: position() });
    report('paused');
    return persist(true);
  }

  function planNavigation(
    previous: boolean,
    ended: boolean,
  ): Navigation | undefined {
    const { entries, currentIndex } = saved.state;
    const player = store.state.player;
    if (!player || !entries.length) return;
    if (ended && player.repeat === 'single') {
      const next = entries[currentIndex];
      if (next) return { next };
      return;
    }
    if (player.isShuffleEnabled) {
      const { history, visited } = shuffle;
      if (previous) {
        for (let i = history.length - 1; i >= 0; i--) {
          const next = entries.find((entry) => entry.id === history[i]);
          if (next) {
            return {
              next,
              progress: { history: history.slice(0, i), visited },
            };
          }
        }
        return;
      }
      let choices = entries.filter((entry) =>
        entry !== active && !visited.has(entry.id)
      );
      const wraps = !choices.length && player.repeat === 'all';
      if (wraps) {
        choices = entries.length === 1
          ? entries
          : entries.filter((entry) => entry !== active);
      }
      const next = choices[Math.floor(ports.random() * choices.length)];
      if (next) {
        return {
          next,
          progress: {
            history: active && active !== next
              ? [...history, active.id]
              : history,
            visited: wraps ? new Set() : visited,
          },
        };
      }
      return;
    }
    const index = currentIndex + (previous ? -1 : 1);
    const next = entries[index] ??
      (player.repeat === 'all'
        ? entries[previous ? entries.length - 1 : 0]
        : undefined);
    if (next) return { next };
  }

  async function advance(previous = false, ended = false) {
    const at = lifetime;
    const requested = intent;
    await saved.idle();
    if (!isIntent(at, requested)) return;
    const initialShuffle = shuffle;
    const navigation = planNavigation(previous, ended);
    if (!navigation) {
      if (ended) {
        await persist(true);
        if (isIntent(at, requested)) {
          void stop();
          releaseAudio();
        }
      }
      return;
    }
    const { next, progress } = navigation;
    await withAudioClaim(at, requested, async (owns) => {
      const { entries } = saved.state;
      const index = entries.indexOf(next);
      if (index < 0) return;
      if (
        await saved.write({ entries, currentIndex: index, positionMs: 0 }) !==
          'applied' || active !== next
      ) return;
      // History follows the saved selection, even if Pause canceled playback.
      if (progress && shuffle === initialShuffle) shuffle = progress;
      if (!owns()) return;
      void stop();
      prepareGain();
      await play(0);
    });
  }

  async function run(action: () => Promise<void>) {
    const at = lifetime;
    if (!applies(at) || store.state.busy) return;
    store.update({ busy: true });
    try {
      await action();
    } finally {
      if (applies(at)) store.update({ busy: false });
    }
  }
  function idle(signal: AbortSignal): Promise<void> {
    if (!store.state.busy || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const unsubscribe = store.subscribeKey('busy', (busy) => {
        if (!busy) finish();
      });
      function finish() {
        unsubscribe();
        signal.removeEventListener('abort', finish);
        resolve();
      }
      signal.addEventListener('abort', finish, { once: true });
    });
  }
  function command(command: TransportCommand) {
    if (!applies()) return Promise.resolve();
    ports.onPlaybackIntent?.(localPlayerId);
    if (command === 'pause') return pause();
    return ordered(() => executeCommand(command), undefined, false);
  }
  async function executeCommand(
    command: TransportCommand,
    signal?: AbortSignal,
  ) {
    if (alone) {
      if (command === 'play' && store.state.player?.state !== 'playing') {
        const source = alone.source;
        if (source.kind === 'station') {
          await playLive(source.station);
        } else {
          await playEpisode(
            source.episode,
            source.podcast,
            position(),
            true,
            signal,
          );
        }
      }
      return;
    }
    if (!active) return;
    if (command === 'play' && store.state.player?.state === 'playing') return;
    prepareGain();
    if (command === 'play') {
      await withAudioClaim(lifetime, intent, () => play());
      return;
    }
    return advance(command === 'previous');
  }
  function seek(request: number) {
    if (
      !applies() || !Number.isFinite(request) ||
      alone?.source.kind === 'station' || (!alone && !active)
    ) return Promise.resolve();
    if (alone && !episodeRun) alone.sought = true;
    if (startup?.owns()) {
      // This belongs to the admitted Play, not a replacement intent. Notifying
      // its caller would cancel the preparation signal that still owns it.
      startup.positionMs = request;
      startup.revision++;
      if (alone?.source.kind === 'episode') episodeRun?.sought();
      return Promise.resolve();
    }
    return ordered(() => executeSeek(request));
  }
  async function executeSeek(request: number) {
    if (
      alone?.source.kind === 'station' || (!alone && !active) ||
      !Number.isFinite(request)
    ) return;
    const at = lifetime;
    const requested = intent;
    const entry = alone?.source ?? active;
    const playing = store.state.player?.state === 'playing';
    const reload = media && !media.direct;
    positionStream(seekPosition(request));
    if (reload && playing) await playAudio(() => isIntent(at, requested));
    if (!isIntent(at, requested) || (alone?.source ?? active) !== entry) {
      return;
    }
    update({ positionMs: position() });
    if (alone?.source.kind === 'episode') {
      episodeRun?.seek(position());
      if (store.state.player?.state !== 'playing') episodeRun?.pause();
    }
    const state = store.state.player?.state;
    if (state === 'playing' || state === 'paused') report(state);
    if (state !== 'playing') await persist(true);
  }

  async function ordered(
    action: (owns: () => boolean, signal: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
    notify = true,
    prepare?: (owns: () => boolean, signal: AbortSignal) => Promise<void>,
  ) {
    const at = lifetime;
    if (!applies(at) || signal?.aborted) return;
    const requested = ++intent;
    if (notify) ports.onPlaybackIntent?.(localPlayerId);
    cancelRead();
    const combined = signal
      ? AbortSignal.any([signal, at!.signal])
      : at!.signal;
    const owns = () => isIntent(at, requested) && !combined.aborted;
    if (prepare) await prepare(owns, combined);
    if (!owns()) return;
    if (store.state.busy) await idle(combined);
    if (owns()) await run(() => action(owns, combined));
  }

  function selectEpisode(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
    signal?: AbortSignal,
    fresh = false,
    restart = false,
    ready?: EpisodeReady,
  ) {
    const source = alone?.source;
    const live = source?.kind === 'episode' &&
      source.episode.id === episode.id &&
      (store.state.player?.state === 'playing' ||
        store.state.player?.state === 'paused');
    let selected: Awaited<ReturnType<EpisodeReady>>;
    let selection: { episode: Episode; positionMs: number } | undefined;
    return ordered(
      async (owns, combined) => {
        if (!selected || !owns()) return;
        if (live) {
          if (alone?.source !== source) return;
          if (restart) {
            alone.sought = false;
            await executeSeek(0);
          }
          if (owns()) {
            if (selected.fresh) {
              // Removal/download readiness replaced the resource, not the live
              // occurrence. Do not resume its old retained stream URL.
              await playEpisode(
                selected.episode,
                podcast,
                restart ? 0 : position(),
                true,
                combined,
              );
            } else {
              await executeCommand('play', combined);
            }
          }
          return;
        }
        if (selection && owns()) {
          await playEpisode(
            selection.episode,
            podcast,
            selection.positionMs,
            false,
            combined,
          );
        }
      },
      signal,
      true,
      async (owns, combined) => {
        try {
          if (restart && (!live || !episodeRun)) {
            await ports.progress.mutate(episode, { positionMs: 0 });
            if (!owns()) return;
          }
          selected = ready ? await ready(combined) : { episode, fresh };
        } catch (error) {
          if (owns()) throw error;
          return;
        }
        if (!selected || !owns() || live) return;
        const read = preparation = new AbortController();
        try {
          selection = await ports.progress.prepare(
            selected.episode,
            AbortSignal.any([combined, read.signal]),
            restart ? false : selected.fresh,
          );
          if (!owns() || read.signal.aborted) selection = undefined;
        } catch (error) {
          if (owns() && !read.signal.aborted) throw error;
        } finally {
          if (preparation === read) preparation = undefined;
        }
      },
    );
  }

  function pageHide(keepalive = true) {
    intent++;
    const progress = ports.progress.close();
    const persistence = election?.held ? persist(true, keepalive) : undefined;
    const stopping = stop(keepalive);
    releaseAudio();
    return Promise.allSettled([progress, persistence, stopping]).then(() => {});
  }
  function interruptLive() {
    const at = lifetime;
    if (!applies(at) || store.state.player?.state !== 'playing') return;
    const requested = ++intent;
    void stop();
    releaseAudio();
    function retry() {
      return isIntent(at, requested) ? command('play') : Promise.resolve();
    }
    ports.reportError(new Error('The radio stream stopped.'), retry);
  }
  audio.listen((event) => {
    if (event === 'paused') return pauseOutside();
    if (event === 'playing') return void playOutside();
    if (!election?.held) return;
    if (alone?.source.kind === 'station') {
      // During startup, the play() promise owns error reporting.
      interruptLive();
      return;
    }
    if (alone?.source.kind === 'episode') {
      if (operation) return;
      intent++;
      if (event === 'ended') episodeRun?.end();
      void stop();
      releaseAudio();
      if (event === 'ended') {
        alone = undefined;
        showSavedSong(saved.state.positionMs);
      } else {
        ports.reportError(
          new Error('Could not play this episode in the browser.'),
        );
      }
      return;
    }
    if (!media) return;
    if (event === 'ended') {
      void run(() => advance(false, true)).catch(ports.reportError);
    } else if (!operation) {
      intent++;
      void stop();
      releaseAudio();
      ports.reportError(new Error('Could not play this track in the browser.'));
    }
  });

  function selection(entries: SavedOccurrence[]): SavedSelection {
    const currentIndex = active ? entries.indexOf(active) : -1;
    return {
      entries,
      currentIndex: Math.max(0, currentIndex),
      positionMs: currentIndex < 0
        ? 0
        : alone
        ? saved.state.positionMs
        : position(),
    };
  }
  async function editQueue(entries: SavedOccurrence[]) {
    const result = await saved.write(selection(entries));
    if (result === undefined) {
      throw new Error('The saved queue could not be updated. Try again.');
    }
    return result;
  }
  async function move(id: string, index: number) {
    const entries = [...saved.state.entries];
    const from = entries.findIndex((entry) => entry.id === id);
    if (from < 0 || index < 0 || index >= entries.length || index === from) {
      return;
    }
    entries.splice(index, 0, ...entries.splice(from, 1));
    return await editQueue(entries);
  }

  const queue: PlaybackQueue = {
    get state(): PlaybackQueue['state'] {
      if (store.state.player?.current?.kind === 'episode') {
        return {
          page: {
            items: [],
            version: saved.state.version ?? 0,
            view: 'upNext',
            currentEntryId: null,
            startIndex: 0,
            total: 0,
            offset: 0,
            limit: pageSize,
          },
          loading: false,
          writing: false,
          dragging: null,
          error: null,
          conflicted: false,
        };
      }
      const {
        entries,
        currentIndex,
        version,
        error,
        conflicted,
        writing,
        loading,
      } = saved.state;
      const all = !!store.state.player?.isShuffleEnabled;
      const startIndex = all || !entries.length ? 0 : currentIndex + 1;
      const items: QueueItem[] = entries.slice(
        startIndex,
        startIndex + view.state.limit,
      ).map((entry, i) => ({
        kind: 'song',
        song: view.state.songs.get(entry.songId) ?? placeholder(entry.songId),
        entryId: entry.id,
        position: startIndex + i,
        reference: { kind: 'song', id: entry.songId },
      }));
      return {
        page: version === null ? null : {
          items,
          version,
          view: all ? 'all' : 'upNext',
          currentEntryId: entries[currentIndex]?.id ?? null,
          startIndex,
          total: entries.length - startIndex,
          offset: 0,
          limit: view.state.limit,
        },
        loading,
        error,
        conflicted,
        writing,
        dragging: view.state.dragging,
      };
    },
    show(id) {
      view.update({ visible: !!id, limit: pageSize, dragging: null });
      hydrate();
      if (id && saved.state.version === null) return saved.refresh();
    },
    refresh: saved.refresh,
    more() {
      view.update({ limit: view.state.limit + pageSize });
      hydrate();
      return Promise.resolve();
    },
    move,
    remove(id) {
      return editQueue(saved.state.entries.filter((entry) => entry.id !== id));
    },
    beginDrag(id) {
      if (saved.state.writing || view.state.dragging) return false;
      view.update({ dragging: id });
      return true;
    },
    cancelDrag() {
      view.update({ dragging: null });
    },
    drop(id) {
      const from = view.state.dragging;
      queue.cancelDrag();
      if (from) {
        return move(
          from,
          saved.state.entries.findIndex((entry) => entry.id === id),
        );
      }
    },
    async artwork(reference, signal) {
      if (!applies() || reference.kind !== 'song') return null;
      signal?.throwIfAborted();
      try {
        return (await song(reference.id)).artwork;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
  };

  function captureQueueTarget(): Enqueue | null {
    const at = lifetime;
    if (!applies(at)) return null;
    return async (references, options, signal) => {
      if (!applies(at)) {
        throw new Error('The playback session changed. Try again.');
      }
      function requirePlaybackSlot() {
        if (options.startPlaying && alone && store.state.busy) {
          throw new Error(
            'Wait for the station to finish starting, then try again.',
          );
        }
      }
      if (options.startPlaying) {
        intent++;
        cancelRead();
        ports.onPlaybackIntent?.(localPlayerId);
      }
      requirePlaybackSlot();
      if (options.startPlaying) prepareGain();
      const requested = intent;
      const combined = signal
        ? AbortSignal.any([signal, at!.signal])
        : at!.signal;
      await saved.start();
      combined.throwIfAborted();
      async function enqueue(owns?: () => boolean) {
        const ids = await ports.resolveReferences(references, combined);
        await saved.idle();
        combined.throwIfAborted();
        if (!applies(at) || (owns && !owns())) return;
        requirePlaybackSlot();
        if (!ids.length) {
          throw new Error('No songs are available for this action.');
        }
        const entries = options.clear ? [] : [...saved.state.entries];
        const where = options.where;
        const next = active ? entries.indexOf(active) + 1 : 0;
        const additions = ids.map(saved.occurrence);
        if (where === 'mix') {
          for (const entry of additions) {
            entries.splice(
              next + Math.floor(ports.random() * (entries.length - next + 1)),
              0,
              entry,
            );
          }
        } else {
          const index = where === 'next'
            ? next
            : !where || where === 'end'
            ? entries.length
            : 'position' in where
            ? where.position
            : entries.findIndex((entry) => entry.id === where.afterEntry) + 1;
          entries.splice(index, 0, ...additions);
        }
        const result = await saved.write(selection(entries));
        if (result === 'conflict') {
          throw new Error('The saved queue changed elsewhere. Try again.');
        }
        if (result === 'applied' && owns?.()) {
          prepareGain();
          await run(() => play());
        }
      }
      return options.startPlaying
        ? withAudioClaim(at, requested, enqueue, combined)
        : enqueue();
    };
  }

  function setVolume(value: number) {
    const volume = Math.max(0, Math.min(100, value));
    audio.volume(volume);
    update({ volume });
  }

  const target: PlaybackTarget = {
    kind: 'local',
    queue,
    get state() {
      const player = store.state.player;
      return {
        ...store.state,
        player: alone?.source.kind === 'episode' && player
          ? { ...player, repeat: 'off' as const, isShuffleEnabled: false }
          : player,
        selectedId: localPlayerId,
        hasQueueItems: alone?.source.kind === 'episode'
          ? false
          : saved.state.entries.length > 0,
        volumeIntent: null,
      };
    },
    captureQueueSongs() {
      const generation = api.generation;
      const ids = saved.state.entries.map((entry) => entry.songId);
      return (signal) => {
        signal.throwIfAborted();
        if (generation !== api.generation) {
          throw new DOMException('Session changed', 'AbortError');
        }
        return Promise.resolve([...ids]);
      };
    },
    position,
    command,
    seek,
    captureQueueTarget,
    setShuffle(enabled) {
      shuffle = { history: [], visited: new Set(active ? [active.id] : []) };
      update({ isShuffleEnabled: enabled });
      hydrate();
      return Promise.resolve();
    },
    setRepeat(repeat) {
      update({ repeat });
      return Promise.resolve();
    },
    beginVolume() {},
    endVolume() {},
    previewVolume: setVolume,
    setVolume,
  };
  return {
    target,
    start,
    reset,
    invalidateSongs,
    playStation(station: RadioStation) {
      return ordered(() => playLive(station));
    },
    playEpisode(
      episode: Episode,
      podcast: Pick<Podcast, 'id' | 'title'>,
      signal?: AbortSignal,
      fresh = false,
    ) {
      return selectEpisode(episode, podcast, signal, fresh);
    },
    startOverEpisode(
      episode: Episode,
      podcast: Pick<Podcast, 'id' | 'title'>,
      signal?: AbortSignal,
      ready?: EpisodeReady,
    ) {
      return selectEpisode(episode, podcast, signal, false, true, ready);
    },
    pageHide,
    pageHidden: () => ports.progress.hidden(),
    acquireVideo: (current: () => boolean) =>
      video?.acquire(current) ?? Promise.resolve(false),
    releaseVideo: () => video?.release(),
    subscribe: store.subscribe,
    artwork: () =>
      alone
        ? alone.source.kind === 'station'
          ? alone.source.station.artwork
          : alone.source.episode.artwork
        : store.state.player?.current?.kind === 'song'
        ? store.state.player.current.song.artwork ?? null
        : null,
  };
}
