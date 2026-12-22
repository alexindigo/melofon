import {
  createEffect,
  createSignal,
  Match,
  onCleanup,
  Show,
  Switch,
} from 'solid-js';
import { ManagePlayersDialog } from './components/ManagePlayersDialog.tsx';
import { NowPlayingCompact } from './components/NowPlayingCompact.tsx';
import { NowPlayingExpanded } from './components/NowPlayingExpanded.tsx';
import { SpeakerManagerDialog } from './components/SpeakerManagerDialog.tsx';
import { type AppBindings, AppContext, useApp } from './context.ts';
import { Shell } from './Shell.tsx';
import { SignIn } from './SignIn.tsx';
import { OverlayScope, useOverlays } from './primitives/Surface.tsx';

function SignedInApp() {
  const app = useApp();
  const overlays = useOverlays();
  const [drawer, setDrawer] = createSignal(false);
  const [returnToCompact, setReturnToCompact] = createSignal(false);
  const expanded = () => app.overlay() === 'expanded';
  const compact = () => app.overlay() === 'compact';
  const visible = () => app.overlay() !== 'closed';
  const management = app.management;
  let opener: HTMLElement | undefined;

  function openCompact(from: HTMLElement): void {
    if (!visible()) opener = from;
    setReturnToCompact(false);
    app.showOverlay('compact');
  }
  function collapse(): void {
    setReturnToCompact(true);
    app.showOverlay('compact');
  }
  function close(): void {
    app.showOverlay('closed');
    queueMicrotask(() => {
      if (!visible()) opener?.focus({ preventScroll: true });
    });
  }
  function toggleCompact(from: HTMLElement): void {
    if (compact()) close();
    else openCompact(from);
  }
  function handleEscape(event: KeyboardEvent): void {
    if (
      event.key !== 'Escape' || event.defaultPrevented || overlays.isOpen() ||
      management()
    ) return;
    if (drawer() && !expanded()) {
      event.preventDefault();
      setDrawer(false);
    } else if (visible()) {
      event.preventDefault();
      close();
    }
  }
  const mobile = matchMedia('(width < 768px)');
  function closeDrawerOnDesktop(event: MediaQueryListEvent): void {
    if (!event.matches) setDrawer(false);
  }
  mobile.addEventListener('change', closeDrawerOnDesktop);
  document.addEventListener('keydown', handleEscape);
  onCleanup(() => {
    mobile.removeEventListener('change', closeDrawerOnDesktop);
    document.removeEventListener('keydown', handleEscape);
    app.queue.show(null);
    app.localPlayback.queue.show(null);
    void app.bookmarks.show(null);
    app.speakers.show(false);
  });

  createEffect(
    () =>
      visible() && app.playback().kind === 'household'
        ? app.players.state.selectedId
        : null,
    (id) => void app.queue.show(id),
  );
  createEffect(
    () =>
      visible() && app.playback().kind === 'local'
        ? app.localPlayback.state.selectedId
        : null,
    (id) => void app.localPlayback.queue.show(id),
  );
  createEffect(
    () => {
      if (!visible() || !app.bookmarksAvailable()) return null;
      const current = app.playback().state.player?.current;
      return current?.kind === 'song' ? current.song.id : null;
    },
    (id) => void app.bookmarks.show(id),
  );
  createEffect(
    () =>
      (visible() && app.playback().kind === 'household') ||
      management()?.kind === 'speakers',
    (shown) => void app.speakers.show(shown),
  );

  return (
    <>
      <Shell
        expanded={expanded()}
        compact={compact()}
        drawer={drawer()}
        setDrawer={setDrawer}
        openCompact={openCompact}
        toggleCompact={toggleCompact}
      >
        <Show when={compact()}>
          <NowPlayingCompact
            close={close}
            expand={() => app.showOverlay('expanded')}
            focusExpand={returnToCompact()}
          />
        </Show>
        <Show when={expanded()}>
          <NowPlayingExpanded library={close} collapse={collapse} />
        </Show>
      </Shell>
      <Show when={management()} keyed>
        {(request) =>
          request.kind === 'speakers'
            ? <SpeakerManagerDialog request={request} />
            : <ManagePlayersDialog opener={request.opener} />}
      </Show>
    </>
  );
}

function AppScreen() {
  const app = useApp();
  function retry(): void {
    void app.session.boot();
  }
  return (
    <Switch>
      <Match when={app.session.state.status === 'signed-in'}>
        <OverlayScope>
          <SignedInApp />
        </OverlayScope>
      </Match>
      <Match when={app.session.state.status === 'signed-out'}>
        <SignIn model={app.signIn} ended={app.session.state.ended} />
      </Match>
      <Match when={app.session.state.status === 'unavailable'}>
        <main class='auth-screen'>
          <section class='sign-in'>
            <h1>Melofon</h1>
            <p>Could not reach the server.</p>
            <button type='button' class='primary-action' onClick={retry}>
              Try again
            </button>
          </section>
        </main>
      </Match>
      <Match when={app.session.state.status === 'booting'}>
        <main class='auth-screen'>
          <section class='sign-in'>
            <h1>Melofon</h1>
            <p role='status'>Connecting...</p>
          </section>
        </main>
      </Match>
    </Switch>
  );
}

export function App(props: { bindings: AppBindings }) {
  return (
    <AppContext value={props.bindings}>
      <AppScreen />
    </AppContext>
  );
}
