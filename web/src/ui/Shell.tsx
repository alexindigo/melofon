import { createEffect, createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
  activeSection,
  formatShellRoute,
  isNavigationClick,
  labels,
  libraryViews,
  screenTitle,
  sections,
  type ShellRoute,
} from '../client/shell.ts';
import { useApp } from './context.ts';
import { Crystal, Icon, type IconName } from './primitives/Icon.tsx';

function NavLink(props: {
  route: ShellRoute;
  navigate(route: ShellRoute): void;
  label: string;
  active: boolean;
  icon?: IconName;
}) {
  function follow(event: MouseEvent): void {
    if (!isNavigationClick(event)) return;
    event.preventDefault();
    props.navigate(props.route);
  }
  return (
    <a
      class={['nav-link', { 'is-current': props.active }]}
      href={formatShellRoute(props.route)}
      aria-current={props.active ? 'page' : undefined}
      onClick={follow}
    >
      <Show when={props.icon} keyed>{(icon) => <Icon name={icon} />}</Show>
      <span class='nav-label'>{props.label}</span>
    </a>
  );
}

function Sidebar(
  props: { open: boolean; navigate(route: ShellRoute): void; close(): void },
) {
  const app = useApp();
  const route = app.route;
  let closeButton: HTMLButtonElement | undefined;
  createEffect(() => props.open, function focusDrawer(open) {
    if (open) closeButton?.focus();
  });
  function current(section: 'playlists' | 'settings'): boolean {
    return route().section === section;
  }
  return (
    <aside
      id='app-navigation'
      class={['sidebar', { 'is-open': props.open }]}
      aria-label='Melofon'
    >
      <header class='sidebar-heading'>
        <Crystal />
        <span>melofon</span>
        <button
          ref={closeButton}
          class='drawer-close icon-button'
          type='button'
          aria-label='Close navigation'
          onClick={props.close}
        >
          <Icon name='close' />
        </button>
      </header>
      <div class='sidebar-scroll'>
        <nav aria-label='Library' class='sidebar-group'>
          <h2>Library</h2>
          <For each={libraryViews}>
            {(view) => {
              function isActive(): boolean {
                const current = route();
                return current.section === 'library' && current.view === view;
              }
              return (
                <Show when={view !== 'favorites' || app.favoritesAvailable()}>
                  <NavLink
                    route={{ section: 'library', view }}
                    navigate={props.navigate}
                    label={labels[view]}
                    active={isActive()}
                    icon={view === 'favorites' ? 'heart' : view}
                  />
                </Show>
              );
            }}
          </For>
        </nav>
        <nav aria-label='Playlists' class='sidebar-group'>
          <NavLink
            route={{ section: 'playlists' }}
            navigate={props.navigate}
            active={current('playlists')}
            label='Playlists'
            icon='playlist'
          />
        </nav>
      </div>
      <nav aria-label='Settings' class='sidebar-footer'>
        <NavLink
          route={{ section: 'settings' }}
          navigate={props.navigate}
          active={current('settings')}
          label='Settings'
          icon='settings'
        />
      </nav>
    </aside>
  );
}

function TopBar(
  props: { open: boolean; toggle(): void; navigate(route: ShellRoute): void },
) {
  const app = useApp();
  let opener: HTMLButtonElement | undefined;
  createEffect(() => props.open, function restoreFocus(open, wasOpen) {
    if (!open && wasOpen) opener?.focus();
  });
  function search(
    event: SubmitEvent & { currentTarget: HTMLFormElement },
  ): void {
    event.preventDefault();
    const query = String(new FormData(event.currentTarget).get('query') ?? '')
      .trim();
    if (query) props.navigate({ section: 'search', query });
  }
  function searchValue(): string {
    const route = app.route();
    return route.section === 'search' ? route.query : '';
  }
  return (
    <header class='top-bar'>
      <button
        ref={opener}
        class='drawer-toggle icon-button'
        type='button'
        aria-label='Toggle navigation'
        aria-controls='app-navigation'
        aria-expanded={props.open ? 'true' : 'false'}
        onClick={props.toggle}
      >
        <Icon name='menu' />
      </button>
      <nav class='section-tabs' aria-label='Media'>
        <For each={sections}>
          {(section) => (
            <NavLink
              route={section === 'library'
                ? { section, view: 'albums' }
                : { section }}
              navigate={props.navigate}
              label={labels[section]}
              active={activeSection(app.route()) === section}
            />
          )}
        </For>
      </nav>
      <form class='library-search' role='search' onSubmit={search}>
        <button class='icon-button' type='submit' aria-label='Search library'>
          <Icon name='search' />
        </button>
        <input
          type='search'
          name='query'
          placeholder='Search library'
          aria-label='Search library query'
          value={searchValue()}
        />
      </form>
    </header>
  );
}

const transport = [
  { icon: 'shuffle', label: 'Shuffle' },
  { icon: 'prev', label: 'Previous' },
  { icon: 'play', label: 'Play' },
  { icon: 'next', label: 'Next' },
  { icon: 'repeat', label: 'Repeat' },
] as const;

function PlaybackBar() {
  return (
    <footer class='playback-bar' aria-label='Playback'>
      <div class='transport'>
        <For each={transport}>
          {(item) => (
            <button
              type='button'
              class={['icon-button transport-button', {
                'transport-play': item.icon === 'play',
              }]}
              aria-label={item.label}
              disabled
            >
              <Icon name={item.icon} />
            </button>
          )}
        </For>
      </div>
      <div class='playback-track'>
        <span>Nothing playing</span>
        <div class='timeline' aria-hidden='true'>
          <span class='tnum'>0:00</span>
          <span class='track-lane' />
          <span class='tnum'>0:00</span>
        </div>
      </div>
      <div class='playback-output'>
        <button type='button' class='icon-button' aria-label='Volume' disabled>
          <Icon name='volume' />
        </button>
        <button type='button' class='icon-button' aria-label='Player' disabled>
          <Icon name='airplay' />
        </button>
        <button type='button' class='icon-button' aria-label='Queue' disabled>
          <Icon name='queue' />
        </button>
      </div>
    </footer>
  );
}

function Settings() {
  const app = useApp();
  const [failed, setFailed] = createSignal(false);
  async function exit(): Promise<void> {
    setFailed(false);
    try {
      await app.session.signOut();
    } catch {
      setFailed(true);
    }
  }
  return (
    <section class='settings-account' aria-label='Account'>
      <h2>Account</h2>
      <p>{app.account()?.displayName}</p>
      <button
        class='secondary-action'
        type='button'
        disabled={app.session.state.isSigningOut}
        onClick={exit}
      >
        <Icon name='signOut' />
        <span>
          {app.session.state.isSigningOut ? 'Signing out...' : 'Sign out'}
        </span>
      </button>
      <Show when={failed()}>
        <p class='auth-error' role='alert'>Could not sign out. Try again.</p>
      </Show>
    </section>
  );
}

function RouteOutlet(props: { route: ShellRoute }) {
  return (
    <main class='main-region' aria-labelledby='screen-heading'>
      <div class='route-content'>
        <h1 id='screen-heading'>{screenTitle(props.route)}</h1>
        <Show when={props.route.section === 'settings'}>
          <Settings />
        </Show>
        <Show
          when={props.route.section === 'search' ? props.route : undefined}
          keyed
        >
          {(search) => <p>Search: {search.query}</p>}
        </Show>
      </div>
    </main>
  );
}

export function Shell() {
  const app = useApp();
  const [drawer, setDrawer] = createSignal(false);
  function toggleDrawer(): void {
    setDrawer(!drawer());
  }
  function closeDrawer(): void {
    setDrawer(false);
  }
  function navigate(route: ShellRoute): void {
    if (app.navigate(route)) closeDrawer();
  }
  const handleEscape: JSX.EventHandler<HTMLDivElement, KeyboardEvent> =
    function handleEscape(event) {
      if (event.key !== 'Escape' || !drawer()) return;
      event.preventDefault();
      closeDrawer();
    };

  return (
    <div class='app-shell' onKeyDown={handleEscape}>
      <TopBar open={drawer()} toggle={toggleDrawer} navigate={navigate} />
      <Show when={drawer()}>
        <button
          class='drawer-backdrop'
          type='button'
          aria-label='Dismiss navigation'
          tabindex={-1}
          onClick={closeDrawer}
        />
      </Show>
      <Sidebar open={drawer()} navigate={navigate} close={closeDrawer} />
      <RouteOutlet route={app.route()} />
      <PlaybackBar />
    </div>
  );
}
