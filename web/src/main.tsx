import { render } from '@solidjs/web';
import { createApiClient } from './client/api.ts';
import {
  type Clock,
  createEventBus,
  type EventSocket,
} from './client/events.ts';
import { createPreferences } from './client/preferences.ts';
import { createRouter } from './client/router.ts';
import { createSession, type Session } from './client/session.ts';
import {
  createSignIn,
  formatShellRoute,
  parseShellRoute,
  screenTitle,
} from './client/shell.ts';
import { deviceName } from './platform/device.ts';
import { createStorage } from './platform/storage.ts';
import { createTitle } from './platform/title.ts';
import { hasFeature } from './protocol/capabilities.ts';
import { App } from './ui/App.tsx';
import type { AppBindings } from './ui/context.ts';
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
  });
  events.subscribe(function startOnHello(state) {
    if (state.hello) preferences.start();
  });
  const router = createRouter({
    environment: { history, location, listen: listenNavigation },
    parse: parseShellRoute,
    format: formatShellRoute,
    factory: solidState,
  });
  const session: Session = createSession({
    api,
    events,
    clock,
    factory: solidState,
    clearPersonal() {
      preferences.reset();
      router.showOverlay('closed');
    },
  });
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
    if (state.status === 'signed-in') signIn.reset();
    updateTitle();
  });
  const bindings: AppBindings = {
    session,
    signIn,
    navigate: router.navigate,
    route: () => router.state.route,
    account: () => session.state.me,
    favoritesAvailable: () => hasFeature(session.state.server, 'personal'),
  };
  router.start();
  render(() => <App bindings={bindings} />, root);
  void session.boot();
}

mountApp();
