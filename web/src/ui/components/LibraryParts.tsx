import type { JSX } from '@solidjs/web';
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
} from 'solid-js';
import {
  type Catalog,
  type LibraryScope,
  supportsPersonal,
} from '../../client/catalog.ts';
import type { CatalogPage } from '../../client/collection-reads.ts';
import type { MediaReference } from '../../client/players.ts';
import {
  formatShellRoute,
  isNavigationClick,
  type ShellRoute,
} from '../../client/shell.ts';
import type { Personal } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { LibraryFilter } from './LibraryFilter.tsx';
import { MediaActionMenu } from './MediaActionMenu.tsx';
import { AddToPlaylistMenu } from './AddToPlaylistMenu.tsx';
import { DownloadMenu } from './DownloadMenu.tsx';
import { ShareAction } from './MediaExports.tsx';
import { ShareDialog, type ShareForm } from './ShareDialog.tsx';

export { PageFooter, ResultsStatus } from './PageFooter.tsx';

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
  current?: boolean;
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
      aria-current={props.current ? 'page' : undefined}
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
  const [playlistPicker, setPlaylistPicker] = createSignal<{
    opener: HTMLElement;
    songs(signal: AbortSignal): Promise<string[]>;
  }>();
  const [shareForm, setShareForm] = createSignal<ShareForm>();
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
    <>
      <MediaActionMenu
        title={props.title}
        instantMix={props.item.kind !== 'folder'}
        personal={editable() ? props.personal : undefined}
        personalWriting={personalWriting()}
        onStar={star}
        onRate={rate}
        run={(action) =>
          void app.runMediaAction(
            action,
            props.item,
            props.scope ?? app.scope(),
          )}
        error={app.reportError}
        extra={(close, opener) => (
          <>
            <Show when={props.item.kind !== 'folder' && props.item}>
              {(item) => (
                <>
                  <DownloadMenu
                    kind={item().kind}
                    id={item().id}
                    close={close}
                  />
                  <ShareAction
                    kind={item().kind}
                    id={item().id}
                    title={props.title}
                    close={close}
                    opener={opener}
                    show={setShareForm}
                  />
                </>
              )}
            </Show>
            <Show
              when={app.playlists.canCreate() &&
                (props.item.kind === 'song' || props.item.kind === 'album')}
            >
              <button
                type='button'
                class='menu-action'
                onClick={() => {
                  const item = props.item;
                  if (item.kind !== 'song' && item.kind !== 'album') return;
                  const scope = props.scope ?? app.scope();
                  close();
                  setPlaylistPicker({
                    opener: opener(),
                    async songs(signal) {
                      return item.kind === 'song'
                        ? [item.id]
                        : (await app.catalog.album(item.id, scope, signal))
                          .songs
                          .map(({ id }) => id);
                    },
                  });
                }}
              >
                Add to playlist...
              </button>
            </Show>
          </>
        )}
      />
      <Show when={playlistPicker()} keyed>
        {(picker) => (
          <AddToPlaylistMenu
            {...picker}
            dismiss={() => setPlaylistPicker(undefined)}
          />
        )}
      </Show>
      <Show when={app.shares.available() && shareForm()} keyed>
        {(form) => (
          <ShareDialog
            form={form}
            dismiss={() => setShareForm(undefined)}
          />
        )}
      </Show>
    </>
  );
}

export function usePage<T>(
  reader: () => (
    offset: number,
    signal: AbortSignal,
  ) => Promise<CatalogPage<T>>,
  owner?: Pick<Catalog, 'page'>,
) {
  const { catalog } = useApp();
  const model = (owner ?? catalog).page<T>();
  createEffect(reader, (read) => {
    void model.start(read);
  });
  onCleanup(model.dispose);
  return model;
}

export function useResource<T>(
  reader: () => (signal: AbortSignal) => Promise<T>,
  owner?: Pick<Catalog, 'resource'>,
) {
  const { catalog } = useApp();
  const model = (owner ?? catalog).resource<T>();
  createEffect(reader, (read) => {
    void model.start(read);
  });
  onCleanup(model.dispose);
  return model;
}
