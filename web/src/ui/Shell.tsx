import { createEffect, createSignal, For, Match, Show, Switch } from 'solid-js';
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
import { EmptyLibraryOnboarding } from './components/EmptyLibraryOnboarding.tsx';
import { PlaybackBar } from './components/PlaybackBar.tsx';
import { ResultsStatus } from './components/LibraryParts.tsx';
import { PlaylistDialog } from './components/PlaylistDialog.tsx';
import { Wordmark } from './components/Wordmark.tsx';
import { wrapBoundaryTab } from './primitives/focus-boundary.ts';
import { Icon, type IconName } from './primitives/Icon.tsx';
import { IconButton } from './primitives/Button.tsx';
import { Screen } from './primitives/Screen.tsx';
import { AppNotice } from './components/AppNotice.tsx';
import { AlbumsView } from './views/AlbumsView.tsx';
import { AlbumDetailView } from './views/AlbumDetailView.tsx';
import { ArtistsView } from './views/ArtistsView.tsx';
import { ArtistDetailView } from './views/ArtistDetailView.tsx';
import { FavoritesView } from './views/FavoritesView.tsx';
import { FoldersView } from './views/FoldersView.tsx';
import { GenresView } from './views/GenresView.tsx';
import { SearchView } from './views/SearchView.tsx';
import { PlaylistDetailView } from './views/PlaylistDetailView.tsx';
import { PlaylistsView } from './views/PlaylistsView.tsx';
import { PodcastDetailView } from './views/PodcastDetailView.tsx';
import { PodcastsView } from './views/PodcastsView.tsx';
import { RadioView } from './views/RadioView.tsx';
import { VideoPlayerView } from './views/VideoPlayerView.tsx';
import { VideosView } from './views/VideosView.tsx';
import { SharesView } from './views/SharesView.tsx';
import { RouteLink } from './components/LibraryParts.tsx';
import { SongsView } from './views/SongsView.tsx';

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
  const [createPlaylist, setCreatePlaylist] = createSignal<HTMLElement>();
  let closeButton: HTMLButtonElement | undefined;
  createEffect(() => props.open, function focusDrawer(open) {
    if (open) closeButton?.focus();
  });
  function wrapDrawerFocus(
    event: KeyboardEvent & { currentTarget: HTMLElement },
  ): void {
    if (!props.open) return;
    const last = event.currentTarget.querySelector<HTMLAnchorElement>(
      '.sidebar-footer a',
    );
    wrapBoundaryTab(event, document.activeElement, closeButton, last);
  }
  function current(section: 'playlists' | 'settings'): boolean {
    return route().section === section;
  }
  return (
    <aside
      id='app-navigation'
      class={['sidebar', { 'is-open': props.open }]}
      role={props.open ? 'dialog' : undefined}
      aria-modal={props.open ? 'true' : undefined}
      aria-label={props.open ? 'Navigation' : 'Melofon'}
      onKeyDown={wrapDrawerFocus}
    >
      <header class='sidebar-heading'>
        <Wordmark />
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
          <div class='sidebar-playlists-heading'>
            <NavLink
              route={{ section: 'playlists' }}
              navigate={props.navigate}
              active={current('playlists') && !routeId()}
              label='Playlists'
            />
            <Show when={app.playlists.canCreate()}>
              <IconButton
                icon='plus'
                label='New playlist'
                onClick={(event) => setCreatePlaylist(event.currentTarget)}
              />
            </Show>
          </div>
          <For each={app.playlists.list.state.data?.items}>
            {(playlist) => (
              <NavLink
                route={{ section: 'playlists', id: playlist.id }}
                navigate={props.navigate}
                active={current('playlists') && routeId() === playlist.id}
                label={playlist.name}
                icon='playlist'
              />
            )}
          </For>
        </nav>
        <Show when={createPlaylist()} keyed>
          {(opener) => (
            <PlaylistDialog
              opener={opener}
              dismiss={() => setCreatePlaylist(undefined)}
              created={({ id }) => props.navigate({ section: 'playlists', id })}
            />
          )}
        </Show>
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
  function routeId() {
    const active = route();
    return 'id' in active ? active.id : undefined;
  }
}

function TopBar(
  props: { open: boolean; toggle(): void; navigate(route: ShellRoute): void },
) {
  const app = useApp();
  let opener: HTMLButtonElement | undefined;
  let tabs: HTMLElement | undefined;
  createEffect(() => props.open, function restoreFocus(open, wasOpen) {
    if (open || !wasOpen) return;
    const active = document.activeElement;
    if (opener?.getClientRects().length) {
      opener.focus({ preventScroll: true });
    } else if (active === document.body || !active?.getClientRects().length) {
      // A desktop resize hides the opener and may also hide the focused close button.
      const next = tabs?.querySelector<HTMLAnchorElement>('a[aria-current]') ??
        tabs?.querySelector<HTMLAnchorElement>('a');
      next?.focus({ preventScroll: true });
    }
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
      <nav ref={tabs} class='section-tabs' aria-label='Media'>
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
      <Show when={app.shares.available()}>
        <RouteLink route={{ section: 'settings', id: 'shares' }}>
          Manage shares
        </RouteLink>
      </Show>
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
  const { catalog, favoritesAvailable, shares } = useApp();
  const libraries = catalog.libraries;
  function libraryRoute() {
    return props.route.section === 'library' ? props.route : undefined;
  }
  function folderRoute() {
    const route = libraryRoute();
    return route?.view === 'folders' ? route : undefined;
  }
  function searchRoute() {
    return props.route.section === 'search' ? props.route : undefined;
  }
  function libraryStatus() {
    return (
      <ResultsStatus
        busy={!libraries.state.data && libraries.state.busy}
        error={libraries.state.error}
        empty={false}
        label='libraries'
        retry={libraries.refresh}
      />
    );
  }
  return (
    <main class='main-region' aria-labelledby='screen-heading'>
      <Switch fallback={<Screen title={screenTitle(props.route)} />}>
        <Match when={props.route.section === 'playlists' && props.route}>
          {(route) => (
            <Show when={route().id} keyed fallback={<PlaylistsView />}>
              {(id) => <PlaylistDetailView id={id} />}
            </Show>
          )}
        </Match>
        <Match when={props.route.section === 'settings' && props.route}>
          {(route) => (
            <Show
              when={route().id === 'shares' && shares.available()}
              fallback={
                <Screen title='Settings'>
                  <Settings />
                </Screen>
              }
            >
              <SharesView />
            </Show>
          )}
        </Match>
        <Match when={props.route.section === 'radio'}>
          <RadioView />
        </Match>
        <Match when={props.route.section === 'podcasts' && props.route}>
          {(route) => (
            <Show when={route().id} keyed fallback={<PodcastsView />}>
              {(id) => <PodcastDetailView id={id} />}
            </Show>
          )}
        </Match>
        <Match when={props.route.section === 'videos' && props.route}>
          {(route) => (
            <Show when={route().id} keyed fallback={<VideosView />}>
              {(id) => <VideoPlayerView id={id} />}
            </Show>
          )}
        </Match>
        <Match when={searchRoute()}>
          {(route) => <SearchView query={route().query} />}
        </Match>
        <Match when={libraryRoute()?.view === 'albums'}>
          <Show
            when={libraryRoute()?.id}
            fallback={
              <Show
                when={libraries.state.data}
                fallback={<Screen title='Albums'>{libraryStatus()}</Screen>}
              >
                {(data) => (
                  <Show
                    when={data().length}
                    fallback={
                      <EmptyLibraryOnboarding status={libraryStatus()} />
                    }
                  >
                    <AlbumsView status={libraryStatus()} />
                  </Show>
                )}
              </Show>
            }
          >
            {(id) => <AlbumDetailView id={id()} />}
          </Show>
        </Match>
        <Match when={libraryRoute()?.view === 'artists'}>
          <Show when={libraryRoute()?.id} fallback={<ArtistsView />}>
            {(id) => <ArtistDetailView id={id()} />}
          </Show>
        </Match>
        <Match when={libraryRoute()?.view === 'songs'}>
          <SongsView />
        </Match>
        <Match when={libraryRoute()?.view === 'genres'}>
          <Show when={libraryRoute()?.id} fallback={<GenresView />}>
            {(genre) => <SongsView genre={genre()} />}
          </Show>
        </Match>
        <Match when={folderRoute()} keyed>
          {(route) => (
            <FoldersView libraryId={route.libraryId} path={route.path} />
          )}
        </Match>
        <Match
          when={libraryRoute()?.view === 'favorites' && favoritesAvailable()}
        >
          <FavoritesView />
        </Match>
        <Match when={libraryRoute()?.view === 'favorites'}>
          <Screen title='Favorites'>
            <p class='detail-body'>
              Favorites are not available on this server.
            </p>
          </Screen>
        </Match>
      </Switch>
    </main>
  );
}

export function Shell(props: {
  expanded: boolean;
  compact: boolean;
  drawer: boolean;
  setDrawer(open: boolean): void;
  openCompact(opener: HTMLElement): void;
  toggleCompact(opener: HTMLElement): void;
  children: JSX.Element;
}) {
  const app = useApp();
  function toggleDrawer(): void {
    props.setDrawer(!props.drawer);
  }
  function closeDrawer(): void {
    props.setDrawer(false);
  }
  function navigate(route: ShellRoute): void {
    if (app.navigate(route)) closeDrawer();
  }
  return (
    <div class='app-shell'>
      <div class='shell-browsing' inert={props.expanded}>
        <Show when={props.drawer}>
          <button
            class='drawer-backdrop'
            type='button'
            aria-label='Dismiss navigation'
            tabindex={-1}
            onClick={closeDrawer}
          />
        </Show>
        <Sidebar open={props.drawer} navigate={navigate} close={closeDrawer} />
        <div class='shell-drawer-background' inert={props.drawer}>
          <TopBar
            open={props.drawer}
            toggle={toggleDrawer}
            navigate={navigate}
          />
          <RouteOutlet route={app.route()} />
          <PlaybackBar
            compact={props.compact}
            openCompact={props.openCompact}
            toggleCompact={props.toggleCompact}
          />
        </div>
      </div>
      <div class='shell-drawer-background' inert={props.drawer}>
        {props.children}
        <Show when={!props.expanded && !app.management()}>
          <AppNotice />
        </Show>
      </div>
    </div>
  );
}
