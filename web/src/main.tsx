import { render } from '@solidjs/web';
import { createMemo, createSignal } from 'solid-js';
import { createApiClient } from './client/api.ts';
import { createArtworkCache } from './client/artwork-cache.ts';
import { createCatalog, type LibraryScope } from './client/catalog.ts';
import { createLyrics } from './client/lyrics.ts';
import {
  type Clock,
  createEventBus,
  type EventSocket,
} from './client/events.ts';
import { createPreferences } from './client/preferences.ts';
import { librarySelection, playerMessage } from './client/library-display.ts';
import { createMediaActions } from './client/media-actions.ts';
import { createNowPlaying } from './client/now-playing.ts';
import { createPlayers, isNoTarget, playingSong } from './client/players.ts';
import { createQueue } from './client/queue.ts';
import { createRouter } from './client/router.ts';
import { createSession, type Session } from './client/session.ts';
import {
  createSignIn,
  formatShellRoute,
  parseShellRoute,
  screenTitle,
} from './client/shell.ts';
import { createSpeakers } from './client/speakers.ts';
import { deviceName } from './platform/device.ts';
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
  let dirty: (() => boolean) | undefined;
  function guardNavigation(current: () => boolean): () => void {
    function beforeUnload(event: BeforeUnloadEvent): void {
      if (current()) event.preventDefault();
    }
    dirty = current;
    addEventListener('beforeunload', beforeUnload);
    return () => {
      if (dirty === current) dirty = undefined;
      removeEventListener('beforeunload', beforeUnload);
    };
  }
  const router = createRouter({
    environment: { history, location, listen: listenNavigation },
    parse: parseShellRoute,
    format: formatShellRoute,
    factory: solidState,
    canLeave: () => !dirty?.() || confirm('Discard your library details?'),
  });
  const session: Session = createSession({
    api,
    events,
    clock,
    factory: solidState,
    clearPersonal() {
      preferences.reset();
      mediaActions.reset();
      covers.reset();
      catalog.reset();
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
  const [notice, setNotice] = createSignal<string | null>(null);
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
  });
  const players = createPlayers({
    api,
    events,
    factory: solidState,
    remembered: () => preferences.state.selectedPlayerId,
    remember: preferences.selectPlayer,
    reportError,
  });
  const mediaActions = createMediaActions({
    catalog,
    capturePlayer: players.captureQueueTarget,
    reportError,
  });
  const household = createNowPlaying({ api, events, factory: solidState });
  const lyrics = createLyrics({ api, factory: solidState });
  const queue = createQueue({
    api,
    events,
    factory: solidState,
    covers,
  });
  const speakers = createSpeakers({
    api,
    events,
    factory: solidState,
    refreshPlayers: players.refreshAffected,
  });
  function reportError(error: unknown): void {
    const opener = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    if (isNoTarget(error)) {
      if (!management()) {
        setManagement({ kind: 'speakers', opener, needsSpeaker: true });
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
    if (state.status === 'signed-in') {
      randomSeed ||= String(clock.now());
      signIn.reset();
      void catalog.start();
      void players.start();
    } else randomSeed = '';
    updateTitle();
  });
  preferences.subscribe(function preferenceError(state) {
    if (state.error) setNotice('Could not sync preferences. Try again.');
  });
  router.start();
  render(() => {
    const source = createMemo(() =>
      librarySelection(library(), catalog.libraries.state.data ?? [])
    );
    const scope = createMemo<LibraryScope>(() => source() ? [source()] : []);
    const bindings: AppBindings = {
      session,
      signIn,
      navigate: router.navigate,
      route: () => router.state.route,
      account: () => session.state.me,
      favoritesAvailable: () => hasFeature(session.state.server, 'personal'),
      catalog,
      runMediaAction: mediaActions.run,
      players,
      household,
      lyrics,
      queue,
      speakers,
      overlay: () => router.state.overlay,
      showOverlay: router.showOverlay,
      management,
      showManagement: setManagement,
      playing: () => playingSong(players.state.player),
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
