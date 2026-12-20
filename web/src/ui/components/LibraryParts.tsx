import type { JSX } from '@solidjs/web';
import { createEffect, createMemo, onCleanup, Show } from 'solid-js';
import {
  type CatalogPage,
  type LibraryScope,
  supportsPersonal,
} from '../../client/catalog.ts';
import { runMediaAction } from '../../client/media-actions.ts';
import type { MediaReference } from '../../client/players.ts';
import {
  formatShellRoute,
  isNavigationClick,
  type ShellRoute,
} from '../../client/shell.ts';
import type { Personal } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { LibraryFilter } from './LibraryFilter.tsx';
import { MediaActionMenu } from './MediaActionMenu.tsx';

export function albumRoute(id: string): ShellRoute {
  return { section: 'library', view: 'albums', id };
}

export function artistRoute(id: string): ShellRoute {
  return { section: 'library', view: 'artists', id };
}

export function RouteLink(props: {
  route: ShellRoute;
  class?: string;
  title?: string;
  children: JSX.Element;
}) {
  const app = useApp();
  function follow(event: MouseEvent): void {
    if (!isNavigationClick(event)) return;
    event.preventDefault();
    app.navigate(props.route);
  }
  return (
    <a
      class={props.class}
      href={formatShellRoute(props.route)}
      title={props.title}
      onClick={follow}
    >
      {props.children}
    </a>
  );
}

export function ArtistLink(props: { id: string | null; label: string }) {
  return (
    <Show
      when={props.id}
      keyed
      fallback={<span class='line-label'>{props.label}</span>}
    >
      {(id) => (
        <RouteLink
          route={artistRoute(id)}
          class='line-label'
          title={props.label}
        >
          {props.label}
        </RouteLink>
      )}
    </Show>
  );
}

export function CatalogScope() {
  const app = useApp();
  return (
    <LibraryFilter
      libraries={app.catalog.libraries.state.data ?? []}
      value={app.source()}
      change={app.setSource}
    />
  );
}

export function MediaItemActions(props: {
  item: MediaReference;
  title: string;
  personal?: Personal;
  scope?: LibraryScope;
}) {
  const app = useApp();
  const editable = createMemo(() => {
    const item = props.item;
    if (
      item.kind === 'folder' || !app.favoritesAvailable() ||
      !supportsPersonal(item.kind, item.id)
    ) return;
    return item;
  });
  function star(value: boolean): Promise<void> {
    const item = editable();
    return item
      ? app.catalog.setStar(item.kind, item.id, value)
      : Promise.resolve();
  }
  function rate(value: number | null): Promise<void> {
    const item = editable();
    return item
      ? app.catalog.setRating(item.kind, item.id, value)
      : Promise.resolve();
  }
  function personalWriting(): boolean {
    const item = editable();
    return !!item && app.catalog.personalWriting(item.kind, item.id);
  }
  return (
    <MediaActionMenu
      title={props.title}
      instantMix={props.item.kind !== 'folder'}
      personal={editable() ? props.personal : undefined}
      personalWriting={personalWriting()}
      onStar={star}
      onRate={rate}
      run={(action, signal) =>
        runMediaAction(
          {
            catalog: app.catalog,
            capturePlayer: app.players.captureQueueTarget,
          },
          action,
          props.item,
          props.scope ?? app.scope(),
          signal,
        )}
      error={app.reportError}
    />
  );
}

export function usePage<T>(
  reader: () => (
    offset: number,
    signal: AbortSignal,
  ) => Promise<CatalogPage<T>>,
) {
  const { catalog } = useApp();
  const model = catalog.page<T>();
  createEffect(reader, (read) => {
    void model.start(read);
  });
  onCleanup(model.dispose);
  return model;
}

export function useResource<T>(
  reader: () => (signal: AbortSignal) => Promise<T>,
) {
  const { catalog } = useApp();
  const model = catalog.resource<T>();
  createEffect(reader, (read) => {
    void model.start(read);
  });
  onCleanup(model.dispose);
  return model;
}

export function ResultsStatus(props: {
  busy: boolean;
  error: unknown;
  empty: boolean;
  label: string;
  retry(): void;
}) {
  return (
    <Show when={props.error || props.busy || props.empty}>
      <div class='results-status'>
        <Show when={props.error}>
          <p role='alert'>Could not load {props.label}.</p>
          <Button onClick={props.retry}>Try again</Button>
        </Show>
        <Show when={!props.error && props.busy}>
          <p role='status'>Loading {props.label}...</p>
        </Show>
        <Show when={!props.error && !props.busy && props.empty}>
          <p>No {props.label} found.</p>
        </Show>
      </div>
    </Show>
  );
}

export function PageFooter(props: {
  state: { data: CatalogPage<unknown> | null; busy: boolean; error: unknown };
  label: string;
  more(): void;
  retry(): void;
}) {
  return (
    <div class='page-footer'>
      <ResultsStatus
        busy={props.state.busy}
        error={props.state.error}
        empty={!props.state.data?.items.length}
        label={props.label}
        retry={props.retry}
      />
      <Show when={props.state.data}>
        {(data) => (
          <Show when={data().offset + data().items.length < data().total}>
            <Button onClick={props.more} disabled={props.state.busy}>
              Load more {props.label}
            </Button>
          </Show>
        )}
      </Show>
    </div>
  );
}
