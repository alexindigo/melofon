import { render } from '@solidjs/web';
import { createMemo, createSignal, flush } from 'solid-js';
import { createAdminHats } from './client/admin-hats.ts';
import { createAdminFileNames } from './client/admin-file-names.ts';
import { createAdminLibraries } from './client/admin-libraries.ts';
import { createAdminLog } from './client/admin-log.ts';
import { createAdminPlugins } from './client/admin-plugins.ts';
import { createAdminProposals } from './client/admin-proposals.ts';
import { createAdminSettings } from './client/admin-settings.ts';
import { createAdminUsers } from './client/admin-users.ts';
import { createApiClient } from './client/api.ts';
import { createArtworkCache } from './client/artwork-cache.ts';
import { createCapabilities } from './client/capabilities.ts';
import { createBookmarks } from './client/bookmarks.ts';
import { createCatalog, type LibraryScope } from './client/catalog.ts';
import { createLyrics } from './client/lyrics.ts';
import { createLocalPlayer } from './client/local-player.ts';
import { createEpisodePlayback } from './client/episode-playback.ts';
import { createEpisodeProgress } from './client/episode-progress.ts';
import { createEpisodeActions } from './client/episode-actions.ts';
import { createDownloads } from './client/downloads.ts';
import { createShares } from './client/shares.ts';
import { localQueueReferences } from './client/local-queue-references.ts';
import { createPlaybackReporter } from './client/playback-reporter.ts';
import { createSavedQueue } from './client/saved-queue.ts';
import {
  type Clock,
  createEventBus,
  type EventSocket,
} from './client/events.ts';
import { createPreferences } from './client/preferences.ts';
import { librarySelection, playerMessage } from './client/library-display.ts';
import { createMediaActions } from './client/media-actions.ts';
import { createNowPlaying } from './client/now-playing.ts';
import { createPlaylists } from './client/playlists.ts';
import { createPodcasts } from './client/podcasts.ts';
import { createPlayersTarget } from './client/players-target.ts';
import { createPlayers, isNoTarget, playingSong } from './client/players.ts';
import { noTargetPresentation } from './ui/components/management-recovery.ts';
import { createQueue } from './client/queue.ts';
import { createRadio } from './client/radio.ts';
import { createRouter } from './client/router.ts';
import { createServerOverview } from './client/server-overview.ts';
import { createSession, type Session } from './client/session.ts';
import {
  createSignIn,
  defaultViewRoute,
  formatShellRoute,
  parseShellRoute,
  screenTitle,
} from './client/shell.ts';
import { createSpeakers } from './client/speakers.ts';
import { createVideoPlayer } from './client/video-player.ts';
import { createVideos } from './client/videos.ts';
import { createAudio } from './platform/audio.ts';
import { openPlaybackChannel } from './platform/broadcast.ts';
import { createClipboard } from './platform/clipboard.ts';
import { deviceName } from './platform/device.ts';
import { createVideoPort } from './platform/hls.ts';
import { createMediaSession } from './platform/media-session.ts';
import { createStorage } from './platform/storage.ts';
import { createTitle } from './platform/title.ts';
import { hasFeature } from './protocol/capabilities.ts';
import { App } from './ui/App.tsx';
import type { AppBindings, Management } from './ui/context.ts';
import { solidState } from './ui/solid-state.ts';

const clock: Clock = {
  now: Date.now,
  after(ms, callback) {
    const id = setTimeout(callback, ms);
    return () => clearTimeout(id);
  },
};

function listenNavigation(listener: () => void): () => void {
  addEventListener('popstate', listener);
  addEventListener('hashchange', listener);
  return () => {
    removeEventListener('popstate', listener);
    removeEventListener('hashchange', listener);
  };
}

function createSocket(url: string): EventSocket {
  const native = new WebSocket(url);
  const port: EventSocket = {
    onmessage: null,
    onclose: null,
    close() {
      native.close();
    },
  };
  native.onmessage = (event) => port.onmessage?.(event);
  native.onclose = (event) => port.onclose?.(event);
  return port;
}

function mountApp(): void {
  const root = document.getElementById('app');
  if (!root) throw new Error('Melofon mount element is missing');
  const baseUri = document.baseURI;
  const setTitle = createTitle(document);
  function loseSession(): void {
    session.loseSession();
  }
  const api = createApiClient({
    baseUri,
    fetch(url, init) {
      return fetch(url, init);
    },
    onUnauthorized: loseSession,
  });
  const events = createEventBus({
    baseUri,
    clock,
    factory: solidState,
    createSocket,
    isVisible: () => document.visibilityState === 'visible',
    onVisibilityChange(listener) {
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
    probeMe: (signal) => session.probeMe(signal),
    onUnauthorized: loseSession,
  });
  const preferences = createPreferences({
    api,
    events,
    storage: createStorage(() => localStorage),
    factory: solidState,
  });
  events.subscribe(function startOnHello(state) {
    if (state.hello) preferences.start();
  });
  const dirty = new Set<() => boolean>();
  function hasUnsavedChanges(): boolean {
    // A successful save can reset a draft and navigate in the same turn.
    flush();
    return [...dirty].some((current) => current());
  }
  function confirmDiscard(): boolean {
    return !hasUnsavedChanges() || confirm('Discard unsaved changes?');
  }
  function guardNavigation(current: () => boolean): () => void {
    function beforeUnload(event: BeforeUnloadEvent): void {
      if (current()) event.preventDefault();
    }
    dirty.add(current);
    addEventListener('beforeunload', beforeUnload);
    return () => {
      dirty.delete(current);
      removeEventListener('beforeunload', beforeUnload);
    };
  }
  const router = createRouter({
    environment: { history, location, listen: listenNavigation },
    parse: parseShellRoute,
    format: formatShellRoute,
    factory: solidState,
    canLeave: confirmDiscard,
  });
  const settingsPorts = {
    api,
    events,
    factory: solidState,
    account: () => session.state.me,
    server: () => session.state.server,
  };
  const adminUsers = createAdminUsers(settingsPorts);
  const adminLibraries = createAdminLibraries(settingsPorts);
  const adminFileNames = createAdminFileNames({ ...settingsPorts, clock });
  const adminSettings = createAdminSettings(settingsPorts);
  const adminPlugins = createAdminPlugins(settingsPorts);
  const adminProposals = createAdminProposals({
    ...settingsPorts,
    song: (id, signal) => catalog.song(id, signal),
  });
  const adminHats = createAdminHats(settingsPorts);
  const adminLog = createAdminLog({ ...settingsPorts, baseUri, clock });
  const serverOverview = createServerOverview(settingsPorts);
  const session: Session = createSession({
    api,
    events,
    clock,
    factory: solidState,
    beforeSignOut: () =>
      Promise.all([videoPlayer.suspend(), local.pageHide(false)]).then(
        () => {},
      ),
    clearPersonal() {
      videoPlayer.close();
      videos.reset();
      local.reset();
      bookmarks.reset();
      setPlaybackKind('household');
      preferences.reset();
      mediaActions.reset();
      covers.reset();
      catalog.reset();
      playlists.reset();
      podcasts.reset();
      episodePlayback.reset();
      episodeActions.reset();
      radio.reset();
      shares.reset();
      players.reset();
      household.show(false);
      lyrics.show(null);
      queue.show(null);
      speakers.reset();
      setLibrary('');
      setNotice(null);
      setManagement(null);
      router.showOverlay('closed');
    },
  });
  const [library, setLibrary] = createSignal('');
  const [playbackKind, setPlaybackKind] = createSignal<'household' | 'local'>(
    'household',
  );
  const [notice, updateNotice] = createSignal<
    ReturnType<AppBindings['notice']>
  >(null);
  function setNotice(text: string | null, retry?: () => Promise<void>) {
    updateNotice(text === null ? null : { text, retry });
  }
  const [management, setManagement] = createSignal<Management | null>(null);
  let randomSeed = '';
  const covers = createArtworkCache({ api, events, factory: solidState });
  const catalog = createCatalog({
    api,
    artwork: covers,
    events,
    clock,
    factory: solidState,
    server: () => session.state.server,
    account: () => session.state.me,
    seed: () => randomSeed,
    onSongsInvalidated: () => local.invalidateSongs(),
  });
  const players = createPlayers({
    api,
    events,
    factory: solidState,
    remembered: () => preferences.state.selectedPlayerId,
    remember: preferences.selectPlayer,
    reportError,
    onPlaybackIntent: (id) => episodePlayback.cancelPlayer(id),
  });
  const playlists = createPlaylists({
    api,
    events,
    baseUri,
    factory: solidState,
    server: () => session.state.server,
    account: () => session.state.me,
    songs: catalog.playlistSongs,
  });
  const mediaActions = createMediaActions({
    catalog,
    capturePlayer: () => playback().captureQueueTarget(),
    reportError,
  });
  const household = createNowPlaying({ api, events, factory: solidState });
  const radio = createRadio({
    api,
    events,
    factory: solidState,
    server: () => session.state.server,
    account: () => session.state.me,
  });
  const podcasts = createPodcasts({
    api,
    events,
    factory: solidState,
    server: () => session.state.server,
    account: () => session.state.me,
    onProgress: (id, progress) => episodeProgress.observe(id, progress),
  });
  const downloadAccess = {
    server: () => session.state.server,
    account: () => session.state.me,
  };
  const downloads = createDownloads({
    ...downloadAccess,
    baseUri,
    preferences,
  });
  const shares = createShares({
    ...downloadAccess,
    api,
    events,
    factory: solidState,
    copy: createClipboard<HTMLTextAreaElement>({
      clipboard: () => navigator.clipboard,
      document,
    }),
  });
  const lyrics = createLyrics({ api, factory: solidState });
  const bookmarks = createBookmarks({ api, events, factory: solidState });
  const queue = createQueue({
    api,
    server: () => session.state.server,
    events,
    factory: solidState,
    covers,
    readSong: catalog.song,
  });
  const speakers = createSpeakers({
    api,
    events,
    factory: solidState,
    featureAvailable: (feature) => hasFeature(session.state.server, feature),
    refreshPlayers: players.refreshAffected,
  });
  const householdTarget = createPlayersTarget(
    players,
    queue,
    () => session.state.clockOffsetMs,
  );
  const audio = createAudio(document);
  const label = deviceName(navigator.userAgent);
  const capabilities = createCapabilities(api, label, audio.supports);
  const reporter = createPlaybackReporter(api, clock);
  const videos = createVideos({ api, events, factory: solidState });
  const videoPlayer = createVideoPlayer({
    api,
    discover: videos.discover,
    reporter,
    acquire: (current): Promise<boolean> => local.acquireVideo(current),
    release: (): void => local.releaseVideo(),
    factory: solidState,
  });
  const episodeProgress = createEpisodeProgress({
    api,
    clock,
    events,
    read: podcasts.episode,
    revalidate: podcasts.revalidateEpisode,
    publish: podcasts.publishProgress,
    enabled: () => hasFeature(session.state.server, 'podcast-progress'),
    active: () => session.state.status === 'signed-in',
    clockOffsetMs: () => session.state.clockOffsetMs,
  });
  const local = createLocalPlayer({
    api,
    clock,
    audio,
    radioStream: radio.stream,
    supportsAudio: audio.supports,
    factory: solidState,
    saved: createSavedQueue({ api, events, factory: solidState }),
    reporter,
    progress: episodeProgress,
    onVideoLost: () => videoPlayer.suspend(true),
    channel: openPlaybackChannel,
    tabId: [...crypto.getRandomValues(new Uint32Array(4))].join('-'),
    capabilitiesReady: capabilities.start,
    readSong: catalog.song,
    resolveReferences: (refs, signal) =>
      localQueueReferences(catalog, refs, signal),
    gainMode() {
      const mode = preferences.state.snapshot?.preferences.replayGainMode;
      return mode === 'album' || mode === 'track' ? mode : 'off';
    },
    random: Math.random,
    reportError: (error, retry) => setNotice(playerMessage(error), retry),
    onPlaybackIntent: (id) => episodePlayback.cancelPlayer(id),
  });
  const episodePlayback = createEpisodePlayback({
    events,
    factory: solidState,
    reportError,
    read: podcasts.episode,
    download: (id, signal) => podcasts.download(id, true, signal),
    remove: (id, signal) => podcasts.download(id, false, signal),
    capture() {
      const target = playback();
      if (!target.state.selectedId) return null;
      if (target.kind === 'local') {
        return {
          id: target.state.selectedId,
          play: (episode, podcast, signal, fresh) =>
            local.playEpisode(episode, podcast, signal, fresh),
          startOver: local.startOverEpisode,
        };
      }
      const enqueue = target.captureQueueTarget();
      const restart = players.captureEpisodeTarget((episode) =>
        episodeProgress.mutate(episode, { positionMs: 0 })
      );
      return enqueue
        ? {
          id: target.state.selectedId,
          startOver: restart
            ? (episode, _podcast, signal, ready) =>
              restart(episode, signal, ready)
            : undefined,
          play: (episode, _podcast, signal) =>
            enqueue([{ kind: 'episode', id: episode.id }], {
              where: 'next',
              startPlaying: true,
            }, signal),
        }
        : null;
    },
  });
  const episodeActions = createEpisodeActions({
    available: () => podcasts.canProgress() && !session.state.isSigningOut,
    write: episodeProgress.mutate,
    startOver: episodePlayback.startOver,
    reportError,
  });
  const mediaSession = createMediaSession(navigator.mediaSession, {
    command: (command) => void local.target.command(command).catch(reportError),
    seek: (position) => void local.target.seek(position).catch(reportError),
    position: () => local.target.position(clock.now()),
  });
  local.subscribe(({ player }) => mediaSession(player, local.artwork()));
  addEventListener('pagehide', () => {
    episodePlayback.reset();
    episodeActions.reset();
    videoPlayer.suspend(true);
    void local.pageHide();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') local.pageHidden();
  });
  const playback = () =>
    playbackKind() === 'local' ? local.target : householdTarget;
  function reportError(error: unknown): void {
    const opener = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    if (isNoTarget(error)) {
      const presentation = noTargetPresentation(management());
      if (presentation === 'open-recovery') {
        setManagement({ kind: 'speakers', opener, needsSpeaker: true });
      } else if (presentation === 'notice') {
        setNotice(playerMessage(error));
      }
      return;
    }
    const speakerId = speakers.reportRoomError(error, players.state.player);
    if (speakerId) {
      if (!management() && router.state.overlay === 'closed') {
        setManagement({ kind: 'speakers', opener, speakerId });
      }
      return;
    }
    setNotice(playerMessage(error));
  }
  const signIn = createSignIn({
    clock,
    factory: solidState,
    signIn(username, password) {
      return session.signIn(
        username,
        password,
        deviceName(navigator.userAgent),
      );
    },
  });
  function updateTitle(): void {
    const status = session.state.status;
    setTitle(
      status === 'signed-in'
        ? screenTitle(router.state.route)
        : status === 'signed-out'
        ? 'Sign in'
        : undefined,
    );
  }
  router.subscribe(updateTitle);
  session.subscribe(function updateScreen(state) {
    if (state.isSigningOut) {
      episodeActions.reset();
    }
    if (state.status === 'signed-in') {
      randomSeed ||= String(clock.now());
      signIn.reset();
      void catalog.start();
      void playlists.start();
      shares.start();
      void players.start();
      if (!state.isSigningOut && state.me) {
        local.start(state.me.id);
        void capabilities.start().catch(reportError);
      }
    } else randomSeed = '';
    updateTitle();
  });
  preferences.subscribe(function preferenceError(state) {
    if (state.error) setNotice('Could not sync preferences. Try again.');
    if (state.snapshot) {
      router.useInitialDefault(defaultViewRoute(
        state.snapshot.preferences.defaultView,
        hasFeature(session.state.server, 'personal'),
      ));
    }
  });
  router.start();
  render(() => {
    const source = createMemo(() =>
      librarySelection(library(), catalog.libraries.state.data ?? [])
    );
    const scope = createMemo<LibraryScope>(() => source() ? [source()] : []);
    const favoritesAvailable = createMemo(() =>
      hasFeature(session.state.server, 'personal')
    );
    const bindings: AppBindings = {
      session,
      signIn,
      preferences,
      navigate: router.navigate,
      route: () => router.state.route,
      account: () => session.state.me,
      featureAvailable: (feature) => hasFeature(session.state.server, feature),
      adminUsers,
      adminLibraries,
      adminFileNames,
      adminSettings,
      adminPlugins,
      adminProposals,
      adminHats,
      adminLog,
      serverOverview,
      endSession: session.loseSession,
      favoritesAvailable,
      catalog,
      playlists,
      podcasts,
      episodePlayback,
      episodeActions,
      radio,
      downloads,
      shares,
      videos,
      videoPlayer,
      mountVideo: (id, element) =>
        videoPlayer.open(id, createVideoPort(element)),
      runMediaAction: mediaActions.run,
      players,
      playback,
      localPlayback: local.target,
      playStation: local.playStation,
      selectPlayback(target, id) {
        episodeActions.reset();
        if (target === 'household' && id) players.select(id);
        setPlaybackKind(target);
      },
      bookmarksAvailable: () => hasFeature(session.state.server, 'bookmarks'),
      bookmarks,
      household,
      lyrics,
      queue,
      speakers,
      overlay: () => router.state.overlay,
      showOverlay: router.showOverlay,
      management,
      showManagement: setManagement,
      playing: () => playingSong(playback().state.player),
      source,
      setSource: setLibrary,
      scope,
      viewMode: () =>
        preferences.state.snapshot?.preferences.viewMode === 'list'
          ? 'list'
          : 'grid',
      setViewMode(mode) {
        if (mode !== preferences.state.snapshot?.preferences.viewMode) {
          preferences.update({ viewMode: mode });
        }
      },
      preferencesReady: () => !!preferences.state.snapshot,
      guardNavigation,
      confirmDiscard,
      now: clock.now,
      every(ms, tick) {
        const timer = setInterval(tick, ms);
        return () => clearInterval(timer);
      },
      notice,
      setNotice,
      reportError,
    };
    return <App bindings={bindings} />;
  }, root);
  void session.boot();
}

mountApp();
