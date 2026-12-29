import { createMemo, createSignal, For, Show } from 'solid-js';
import type { ShellRoute } from '../../client/shell.ts';
import type { Folder } from '../../protocol/catalog.ts';
import type { Page } from '../../protocol/types.ts';
import { folderPageControls } from '../components/folder-paging.ts';
import { LibraryFilter } from '../components/LibraryFilter.tsx';
import {
  MediaItemActions,
  ResultsStatus,
  RouteLink,
  useResource,
} from '../components/LibraryParts.tsx';
import { SongTable } from '../components/SongTable.tsx';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Screen } from '../primitives/Screen.tsx';

function folderRoute(libraryId?: string, path?: string): ShellRoute {
  return { section: 'library', view: 'folders', libraryId, path };
}

function FolderActions(props: { folder: Folder }) {
  return (
    <MediaItemActions
      item={{
        kind: 'folder',
        libraryId: props.folder.libraryId,
        path: props.folder.path,
      }}
      title={props.folder.name}
      scope={[props.folder.libraryId]}
    />
  );
}

function FolderPager<T>(
  props: {
    page: Page;
    items: readonly T[];
    label: string;
    busy: boolean;
    go(offset: number): void;
  },
) {
  const controls = createMemo(() =>
    folderPageControls(props.page, props.items.length)
  );
  return (
    <Show when={controls()}>
      {(page) => (
        <div
          class='folder-pager'
          role='group'
          aria-label={`Browse ${props.label}`}
        >
          <Button
            disabled={props.busy || page().previous === undefined}
            onClick={() => {
              const offset = page().previous;
              if (offset !== undefined) props.go(offset);
            }}
          >
            Previous {props.label}
          </Button>
          <span class='tnum line-label'>{page().range}</span>
          <Button
            disabled={props.busy || page().next === undefined}
            onClick={() => {
              const offset = page().next;
              if (offset !== undefined) props.go(offset);
            }}
          >
            Next {props.label}
          </Button>
        </div>
      )}
    </Show>
  );
}

export function FoldersView(props: { libraryId?: string; path?: string }) {
  const app = useApp();
  const [folderOffset, setFolderOffset] = createSignal(0);
  const [songOffset, setSongOffset] = createSignal(0);
  const directory = useResource(() => {
    const scope = props.libraryId ? [props.libraryId] : [];
    const path = props.path ?? '';
    const offsets = { folderOffset: folderOffset(), songOffset: songOffset() };
    return (signal) => app.catalog.folders(scope, path, offsets, signal);
  });
  const source = () =>
    app.catalog.libraries.state.data?.find((library) =>
      library.id === props.libraryId
    );
  const segments = () => props.path?.split('/') ?? [];

  return (
    <Screen
      title='Folders'
      tools={
        <LibraryFilter
          libraries={app.catalog.libraries.state.data ?? []}
          value={props.libraryId ?? ''}
          change={(id) => app.navigate(folderRoute(id || undefined))}
        />
      }
    >
      <div class='catalog-scroll detail-body'>
        <nav class='folder-path' aria-label='Folder path'>
          <Show
            when={props.libraryId}
            fallback={<span aria-current='page'>All libraries</span>}
          >
            <RouteLink route={folderRoute()}>All libraries</RouteLink>
            <Icon name='chevron' />
            <Show
              when={segments().length}
              fallback={
                <span aria-current='page'>
                  {source()?.name ?? directory.state.data?.folder?.name ??
                    'Library'}
                </span>
              }
            >
              <RouteLink route={folderRoute(props.libraryId)}>
                {source()?.name ?? 'Library'}
              </RouteLink>
              <For each={segments()}>
                {(part, index) => (
                  <>
                    <Icon name='chevron' />
                    <Show
                      when={index() < segments().length - 1}
                      fallback={<span aria-current='page'>{part}</span>}
                    >
                      <RouteLink
                        route={folderRoute(
                          props.libraryId,
                          segments().slice(0, index() + 1).join('/'),
                        )}
                      >
                        {part}
                      </RouteLink>
                    </Show>
                  </>
                )}
              </For>
            </Show>
          </Show>
        </nav>
        <ResultsStatus
          label='folders'
          busy={directory.state.busy}
          error={directory.state.error}
          empty={!!directory.state.data &&
            !directory.state.data.folders.total &&
            !directory.state.data.songs.total}
          retry={directory.refresh}
        />
        <Show when={directory.state.data}>
          {(data) => (
            <>
              <ul class='catalog-directory folder-entries'>
                <For
                  each={data().folders.folders}
                  keyed={(folder) => `${folder.libraryId}/${folder.path}`}
                >
                  {(folder) => (
                    <li>
                      <RouteLink
                        route={folderRoute(folder().libraryId, folder().path)}
                        class='folder-link'
                        title={folder().name}
                      >
                        <Icon name='folders' />
                        <span class='line-label'>{folder().name}</span>
                      </RouteLink>
                      <FolderActions folder={folder()} />
                    </li>
                  )}
                </For>
              </ul>
              <FolderPager
                page={data().folders}
                items={data().folders.folders}
                label='folders'
                go={setFolderOffset}
                busy={directory.state.busy}
              />
              <SongTable
                songs={data().songs.songs}
                label='Songs in this folder'
                scope={props.libraryId ? [props.libraryId] : []}
              />
              <FolderPager
                page={data().songs}
                items={data().songs.songs}
                label='songs'
                go={setSongOffset}
                busy={directory.state.busy}
              />
            </>
          )}
        </Show>
      </div>
    </Screen>
  );
}
