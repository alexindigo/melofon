import type { JSX } from '@solidjs/web';
import { createMemo, createSignal, For, Show } from 'solid-js';
import type { AlbumFilters, AlbumsSort } from '../../client/catalog.ts';
import { durationText, groupCards } from '../../client/library-display.ts';
import type { Album } from '../../protocol/types.ts';
import {
  AlbumActions,
  AlbumCard,
  AlbumLink,
} from '../components/AlbumCard.tsx';
import {
  ArtistLink,
  CatalogScope,
  PageFooter,
  usePage,
} from '../components/LibraryParts.tsx';
import { MeasuredRows } from '../components/MeasuredRows.tsx';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Menu } from '../primitives/Menu.tsx';
import { PlayingIndicator } from '../primitives/PlayingIndicator.tsx';
import { Screen } from '../primitives/Screen.tsx';
import { Select } from '../primitives/Select.tsx';
import { SegmentedControl } from '../primitives/SegmentedControl.tsx';
import { VirtualList } from '../primitives/VirtualList.tsx';

const sorts = [
  { value: 'recent', label: 'Recently played' },
  { value: 'frequent', label: 'Most played' },
  { value: 'newest', label: 'Recently added' },
  { value: 'name', label: 'Album name' },
  { value: 'artist', label: 'Artist' },
  { value: 'year', label: 'Year' },
  { value: 'random', label: 'Random' },
] as const;
const modes = [
  { value: 'grid', label: 'Artwork', icon: 'albums' },
  { value: 'list', label: 'List', icon: 'list' },
] as const;
const ratings = [
  { value: '', label: 'Any rating' },
  ...['1', '2', '3', '4', '5'].map((value) => ({
    value,
    label: `${value} or higher`,
  })),
];
type ScrollAnchor = {
  read(): number;
  connect(readIndex: () => number): () => void;
};

function AlbumGrid(props: {
  albums: readonly Album[];
  anchor: ScrollAnchor;
  footer: import('@solidjs/web').JSX.Element;
}) {
  return (
    <MeasuredRows
      class='album-card-row'
      probe={
        <div class='card-probe'>
          <span />
        </div>
      }
    >
      {(size) => {
        const rows = createMemo(() => groupCards(props.albums, size().columns));
        return (
          <VirtualList
            rows={rows()}
            // Cards move between rows when an album is added.
            rowKey={(_row, index) => index}
            rowHeight={size().height}
            overscan={2}
            label='Album artwork'
            scroll={{
              initialRow: () =>
                Math.floor(props.anchor.read() / size().columns),
              connect: (readRow) =>
                props.anchor.connect(() => readRow() * size().columns),
            }}
            footer={props.footer}
            row={(row) => (
              <div class='album-card-row'>
                <For each={row()} keyed={(album) => album.id}>
                  {(album) => <AlbumCard album={album()} />}
                </For>
              </div>
            )}
          />
        );
      }}
    </MeasuredRows>
  );
}

function AlbumRow(props: { album: Album; index: number; offset: number }) {
  const app = useApp();
  const playing = () => app.playing()?.albumId === props.album.id;
  return (
    <div
      role='row'
      aria-rowindex={props.offset + props.index + 2}
      class={['album-table-row', {
        'is-alternate': (props.offset + props.index) % 2 === 0,
        'is-playing': playing(),
      }]}
    >
      <div role='cell' class='album-table-main'>
        <div class='album-playing-slot'>
          <Show when={playing()}>
            <PlayingIndicator />
          </Show>
        </div>
        <ArtworkImage artwork={props.album.artwork} size={160} />
        <AlbumLink album={props.album} />
      </div>
      <div role='cell' class='album-table-artist'>
        <ArtistLink id={props.album.artistId} label={props.album.artistLabel} />
      </div>
      <div role='cell' class='tnum album-table-year'>
        {props.album.year ?? '\u2014'}
      </div>
      <div role='cell' class='tnum album-table-count'>
        {props.album.songCount}
      </div>
      <div role='cell' class='tnum album-table-time'>
        {durationText(props.album.durationMs)}
      </div>
      <div role='cell' class='album-table-actions'>
        <AlbumActions album={props.album} />
      </div>
    </div>
  );
}

function AlbumTable(props: {
  albums: readonly Album[];
  offset: number;
  count: number;
  anchor: ScrollAnchor;
  footer: import('@solidjs/web').JSX.Element;
}) {
  return (
    <MeasuredRows class='album-table-row'>
      {(size) => (
        <VirtualList
          class='album-table'
          rows={props.albums}
          rowKey={(album) => album.id}
          rowHeight={size().height}
          label='Album list'
          rowCount={props.count + 1}
          scroll={{
            initialRow: props.anchor.read,
            connect: props.anchor.connect,
          }}
          footer={props.footer}
          header={
            <div role='rowgroup' class='album-table-header'>
              <div role='row' aria-rowindex={1} class='album-table-row'>
                <div role='columnheader' class='album-table-main'>
                  <span />Album
                </div>
                <div role='columnheader' class='album-table-artist'>Artist</div>
                <div role='columnheader' class='album-table-year'>Year</div>
                <div role='columnheader' class='album-table-count'>Songs</div>
                <div role='columnheader' class='album-table-time'>Time</div>
                <div role='columnheader' class='album-table-actions'>
                  <span class='visually-hidden'>Actions</span>
                </div>
              </div>
            </div>
          }
          row={(album, index) => (
            <AlbumRow album={album()} index={index()} offset={props.offset} />
          )}
        />
      )}
    </MeasuredRows>
  );
}

export function AlbumsView(props: { status: JSX.Element }) {
  const app = useApp();
  const [sort, setSort] = createSignal<AlbumsSort>('recent');
  const [starred, setStarred] = createSignal(false);
  const [rating, setRating] = createSignal('');
  let visibleAlbum = 0;
  let readVisible: (() => number) | undefined;
  const anchor: ScrollAnchor = {
    read: () => visibleAlbum,
    connect(readIndex) {
      readVisible = readIndex;
      return () => {
        if (readVisible === readIndex) readVisible = undefined;
      };
    },
  };
  function changeView(view: 'grid' | 'list'): void {
    visibleAlbum = readVisible?.() ?? visibleAlbum;
    app.setViewMode(view);
  }
  const page = usePage(() => {
    const filters: AlbumFilters = {
      libraryIds: app.scope(),
      sort: sort(),
      isStarred: starred() || undefined,
      minRating: rating() ? Number(rating()) : undefined,
    };
    visibleAlbum = 0;
    return app.catalog.albums(filters);
  });
  const footer = () => (
    <PageFooter
      state={page.state}
      label='albums'
      more={page.more}
      retry={page.refresh}
    />
  );
  return (
    <Screen
      title='Albums'
      tools={
        <>
          <CatalogScope />
          <Show when={app.favoritesAvailable()}>
            <div
              class={['catalog-filters', {
                'is-filtered': starred() || rating() !== '',
              }]}
            >
              <Menu icon='filter' label='Filter albums' title='Album filters'>
                {() => (
                  <div class='catalog-filter-fields'>
                    <label class='checkbox-field'>
                      <input
                        type='checkbox'
                        checked={starred()}
                        onChange={(event) =>
                          setStarred(event.currentTarget.checked)}
                      />Favorites only
                    </label>
                    <Select
                      label='Minimum album rating'
                      options={ratings}
                      value={rating()}
                      onChange={setRating}
                    />
                  </div>
                )}
              </Menu>
            </div>
          </Show>
          <Select
            label='Sort albums'
            appearance='plain'
            options={sorts}
            value={sort()}
            onChange={setSort}
          />
          <SegmentedControl
            label='Album view'
            options={modes}
            value={app.viewMode()}
            disabled={!app.preferencesReady()}
            onChange={changeView}
            iconOnly
          />
        </>
      }
    >
      {props.status}
      <Show
        when={page.state.data?.items.length ? page.state.data : null}
        fallback={footer()}
      >
        {(data) => (
          <Show
            when={app.viewMode() === 'grid'}
            fallback={
              <AlbumTable
                albums={data().items}
                offset={data().offset}
                count={data().total}
                anchor={anchor}
                footer={footer()}
              />
            }
          >
            <AlbumGrid
              albums={data().items}
              anchor={anchor}
              footer={footer()}
            />
          </Show>
        )}
      </Show>
    </Screen>
  );
}
