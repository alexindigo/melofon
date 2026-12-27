import { ApiError, originGuidance } from '../protocol/errors.ts';
import type { Clock } from './events.ts';
import { createState, type StateFactory } from './state.ts';
import {
  formatProposalQuery,
  parseProposalQuery,
  type ProposalQuery,
} from './proposal-query.ts';

export const libraryViews = [
  'albums',
  'artists',
  'songs',
  'genres',
  'folders',
  'favorites',
] as const;
export const sections = ['library', 'radio', 'podcasts', 'videos'] as const;
export type LibraryView = typeof libraryViews[number];
export type MediaSection = typeof sections[number];
export type ShellRoute =
  | { section: 'library'; view: Exclude<LibraryView, 'folders'>; id?: string }
  | {
    section: 'library';
    view: 'folders';
    id?: never;
    libraryId?: string;
    path?: string;
  }
  | {
    section: 'radio' | 'playlists' | 'podcasts' | 'videos';
    id?: string;
  }
  | {
    section: 'settings';
    view?: string;
    id?: string;
    proposals?: ProposalQuery;
  }
  | { section: 'search'; query: string }
  | { section: 'not-found' };

export function parseShellRoute(hash: string): ShellRoute {
  if (hash === '' || hash === '#/' || hash === '#/library') {
    return { section: 'library', view: 'albums' };
  }
  if (!hash.startsWith('#/')) return { section: 'not-found' };
  const [path, ...query] = hash.slice(2).split('?');
  const [section, sub, detail, extra] = path.split('/');
  if (extra !== undefined) return { section: 'not-found' };
  try {
    const id = sub ? decodeURIComponent(sub) : undefined;
    if (section === 'library' && libraryViews.some((view) => view === sub)) {
      const view = sub as LibraryView;
      if (view === 'folders' && detail === undefined) {
        const params = new URLSearchParams(query.join('?'));
        const libraryId = params.get('library') || undefined;
        const relative = params.get('path') || undefined;
        if (relative && !libraryId) return { section: 'not-found' };
        return {
          section,
          view,
          ...(libraryId && { libraryId }),
          ...(relative && { path: relative }),
        };
      }
      if (view === 'folders') return { section: 'not-found' };
      if (!detail) return { section, view };
      if (view === 'albums' || view === 'artists' || view === 'genres') {
        return { section, view, id: decodeURIComponent(detail) };
      }
    }
    if (section === 'settings') {
      if (sub === undefined) return { section };
      if (id && detail !== '') {
        const proposals = id === 'proposals' && query.length
          ? {
            proposals: parseProposalQuery(new URLSearchParams(query.join('?'))),
          }
          : {};
        return detail === undefined
          ? { section, view: id, ...proposals }
          : { section, view: id, id: decodeURIComponent(detail), ...proposals };
      }
    }
    if (detail === undefined) {
      if (
        section === 'playlists' || section === 'podcasts' ||
        section === 'videos'
      ) {
        return id ? { section, id } : { section };
      }
      if (section === 'radio' && sub === undefined) return { section };
      if (section === 'search' && sub === undefined) {
        return {
          section,
          query: new URLSearchParams(query.join('?')).get('q') ?? '',
        };
      }
    }
  } catch {
    // Ignore invalid percent escapes in a manually edited hash.
  }
  return { section: 'not-found' };
}

export function formatShellRoute(route: ShellRoute): string {
  if (route.section === 'search') {
    return `#/search?${new URLSearchParams({ q: route.query })}`;
  }
  if (route.section === 'settings') {
    const view = route.view ? `/${encodeURIComponent(route.view)}` : '';
    const detail = view && route.id ? `/${encodeURIComponent(route.id)}` : '';
    return `#/settings${view}${detail}${
      route.view === 'proposals' && route.proposals
        ? formatProposalQuery(route.proposals)
        : ''
    }`;
  }
  if (
    route.section === 'library' && route.view === 'folders' && route.libraryId
  ) {
    const params = new URLSearchParams({ library: route.libraryId });
    if (route.path) params.set('path', route.path);
    return `#/library/folders?${params}`;
  }
  const path = route.section === 'library'
    ? `${route.section}/${route.view}`
    : route.section;
  return `#/${path}${
    'id' in route && route.id ? `/${encodeURIComponent(route.id)}` : ''
  }`;
}

export const labels = {
  albums: 'Albums',
  artists: 'Artists',
  songs: 'Songs',
  genres: 'Genres',
  folders: 'Folders',
  favorites: 'Favorites',
  library: 'Library',
  radio: 'Radio',
  podcasts: 'Podcasts',
  videos: 'Videos',
  playlists: 'Playlists',
  settings: 'Settings',
  search: 'Search',
  'not-found': 'Page not found',
};

export const defaultViews = [
  ...libraryViews,
  'radio',
  'podcasts',
  'videos',
] as const;

export function defaultViewRoute(
  value: unknown,
  favorites: boolean,
): ShellRoute | undefined {
  if (value === 'radio' || value === 'podcasts' || value === 'videos') {
    return { section: value };
  }
  const view = libraryViews.find((view) => view === value);
  if (view && view !== 'albums' && (view !== 'favorites' || favorites)) {
    return { section: 'library', view };
  }
}

export function screenTitle(route: ShellRoute): string {
  return labels[route.section === 'library' ? route.view : route.section];
}

export function activeSection(route: ShellRoute): MediaSection | null {
  switch (route.section) {
    case 'library':
    case 'search':
    case 'playlists':
      return 'library';
    case 'radio':
    case 'podcasts':
    case 'videos':
      return route.section;
    default:
      return null;
  }
}

export function isNavigationClick(event: {
  button: number;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
}): boolean {
  return event.button === 0 && !event.defaultPrevented && !event.ctrlKey &&
    !event.metaKey && !event.altKey && !event.shiftKey;
}

function signInFailure(error: unknown): string {
  const guidance = originGuidance(error);
  if (guidance) return guidance;
  if (error instanceof ApiError) {
    if (error.code === 'invalid_credentials') {
      return 'That username or password is incorrect.';
    }
    if (error.status === 429) return 'Too many sign-in attempts.';
  }
  return 'Could not sign in. Check that Melofon is reachable and try again.';
}

interface SignInState {
  busy: boolean;
  error: string | null;
  retrySeconds: number;
}

export function createSignIn(ports: {
  signIn(username: string, password: string): Promise<void>;
  clock: Clock;
  factory?: StateFactory;
}) {
  const store = (ports.factory ?? createState)<SignInState>({
    busy: false,
    error: null,
    retrySeconds: 0,
  });
  let until = 0;
  let cancel: (() => void) | undefined;

  function tick(): void {
    cancel?.();
    const remaining = Math.max(0, until - ports.clock.now());
    store.update({ retrySeconds: Math.ceil(remaining / 1000) });
    cancel = remaining
      ? ports.clock.after(remaining % 1000 || 1000, tick)
      : undefined;
  }

  async function submit(username: string, password: string): Promise<void> {
    tick();
    if (store.state.busy || store.state.retrySeconds > 0) return;
    store.update({ busy: true, error: null });
    try {
      await ports.signIn(username, password);
    } catch (error) {
      if (
        error instanceof ApiError && error.status === 429 &&
        error.retryAfter !== null
      ) {
        until = ports.clock.now() + error.retryAfter * 1000;
        tick();
      }
      store.update({ error: signInFailure(error) });
    } finally {
      store.update({ busy: false });
    }
  }

  function reset(): void {
    cancel?.();
    cancel = undefined;
    until = 0;
    store.update({ error: null, retrySeconds: 0 });
  }

  return {
    get state() {
      return store.state;
    },
    submit,
    reset,
  };
}
