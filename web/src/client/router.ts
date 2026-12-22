import { createState, type StateFactory } from './state.ts';

export interface NavigationEnvironment {
  location: {
    readonly hash: string;
    readonly pathname: string;
    readonly search: string;
  };
  history: {
    readonly state: unknown;
    pushState(data: unknown, unused: string, url?: string): void;
    replaceState(data: unknown, unused: string, url?: string): void;
    go(delta: number): void;
  };
  listen(changed: () => void): () => void;
}

function historyFields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object'
    ? value as Record<string, unknown>
    : {};
}

function historyPosition(value: unknown): number | undefined {
  const index = historyFields(value).melofonNavigation;
  return typeof index === 'number' && Number.isSafeInteger(index)
    ? index
    : undefined;
}

// Like OTK, remember an index in each owned entry. A rejected Back or Forward
// traverses to the accepted entry instead of overwriting the rejected one.
export function createNavigation(env: NavigationEnvironment, actions: {
  canOpen(hash: string): boolean;
  apply(hash: string): void;
}) {
  const { history, location } = env;
  let hash = location.hash;
  let index = 0;
  let initial = hash === '' && location.search === '';
  let restore = false;
  let queued: string | undefined;
  let unlisten: (() => void) | undefined;

  function entry(position: number): Record<string, unknown> {
    return { ...historyFields(history.state), melofonNavigation: position };
  }

  function open(next: string): boolean {
    if (!unlisten) return false;
    if (restore) {
      queued = next;
      return false;
    }
    if (next === hash) return true;
    if (!actions.canOpen(next)) return false;
    initial = false;
    history.pushState(
      entry(index + 1),
      '',
      location.pathname + location.search + next,
    );
    index++;
    hash = next;
    actions.apply(next);
    return true;
  }

  function changed(): void {
    const next = location.hash;
    const position = historyPosition(history.state);
    if (position === index && next === hash) {
      if (restore) {
        restore = false;
        const requested = queued;
        queued = undefined;
        if (requested !== undefined) open(requested);
      }
      return;
    }
    const target = position === undefined || position === index
      ? index + 1
      : position;
    if (target !== position) history.replaceState(entry(target), '');
    if (restore || (next !== hash && !actions.canOpen(next))) {
      restore = true;
      history.go(index - target);
      return;
    }
    index = target;
    initial = false;
    hash = next;
    actions.apply(next);
  }

  function start(): void {
    if (unlisten) return;
    index = historyPosition(history.state) ?? 0;
    hash = location.hash;
    history.replaceState(entry(index), '');
    unlisten = env.listen(changed);
    actions.apply(hash);
  }

  function stop(): void {
    unlisten?.();
    unlisten = undefined;
    restore = false;
    queued = undefined;
  }

  function useInitialDefault(next?: string): void {
    const eligible = initial && unlisten && location.hash === '';
    initial = false;
    if (!eligible || !next) return;
    history.replaceState(entry(index), '', location.pathname + next);
    hash = next;
    actions.apply(hash);
  }

  return { open, start, stop, useInitialDefault };
}

export type Overlay = 'closed' | 'compact' | 'expanded';

export function createRouter<Route>(options: {
  environment: NavigationEnvironment;
  parse(hash: string): Route;
  format(route: Route): string;
  canLeave?(current: Route, next: Route): boolean;
  factory?: StateFactory;
}) {
  const store = (options.factory ?? createState)({
    route: options.parse(options.environment.location.hash),
    overlay: 'closed' as Overlay,
  });
  const nav = createNavigation(options.environment, { canOpen, apply });

  function canOpen(hash: string): boolean {
    return options.canLeave?.(store.state.route, options.parse(hash)) ?? true;
  }

  function apply(hash: string): void {
    store.update({ route: options.parse(hash) });
  }

  function navigate(route: Route): boolean {
    return nav.open(options.format(route));
  }

  function showOverlay(overlay: Overlay): void {
    store.update({ overlay });
  }

  return {
    get state() {
      return store.state;
    },
    subscribe: store.subscribe,
    navigate,
    useInitialDefault: (route?: Route) =>
      nav.useInitialDefault(
        route === undefined ? undefined : options.format(route),
      ),
    showOverlay,
    start: nav.start,
    stop: nav.stop,
  };
}
