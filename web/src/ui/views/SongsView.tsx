import { createSignal, Show } from 'solid-js';
import type { SongsSort } from '../../client/catalog.ts';
import {
  CatalogScope,
  PageFooter,
  RouteLink,
  usePage,
} from '../components/LibraryParts.tsx';
import { SongTable } from '../components/SongTable.tsx';
import { useApp } from '../context.ts';
import { Screen } from '../primitives/Screen.tsx';
import { Select } from '../primitives/Select.tsx';

const sorts = [
  { value: 'name', label: 'Name' },
  { value: '-name', label: 'Name, descending' },
  { value: 'artist', label: 'Artist' },
  { value: '-artist', label: 'Artist, descending' },
  { value: 'year', label: 'Year' },
  { value: '-year', label: 'Year, descending' },
  { value: 'newest', label: 'Newest' },
  { value: 'random', label: 'Random' },
] as const;

const ratings = [
  { value: '', label: 'Any rating' },
  ...(['1', '2', '3', '4', '5'] as const).map((value) => ({
    value,
    label: `${value} or higher`,
  })),
];

export function SongsView(props: { genre?: string }) {
  const app = useApp();
  const [sort, setSort] = createSignal<SongsSort>('name');
  const [starred, setStarred] = createSignal(false);
  const [rating, setRating] = createSignal('');
  const [genre, setGenre] = createSignal('');
  const songs = usePage(() =>
    app.catalog.songs({
      libraryIds: app.scope(),
      genre: props.genre ?? (genre() || undefined),
      sort: sort(),
      isStarred: app.favoritesAvailable() && starred() ? true : undefined,
      minRating: app.favoritesAvailable() && rating()
        ? Number(rating())
        : undefined,
    })
  );
  return (
    <Screen
      title={props.genre ?? 'Songs'}
      tools={
        <>
          <CatalogScope />
          <Select
            label='Sort songs'
            options={sorts}
            value={sort()}
            onChange={setSort}
          />
        </>
      }
    >
      <div class='catalog-scroll detail-body'>
        <Show when={props.genre}>
          <nav aria-label='Genre path'>
            <RouteLink route={{ section: 'library', view: 'genres' }}>
              Genres
            </RouteLink>
          </nav>
        </Show>
        <div class='song-filters' aria-label='Song filters'>
          <Show when={!props.genre}>
            <label class='genre-input'>
              <span>Genre</span>
              <input
                type='search'
                placeholder='Any genre'
                onChange={(event) => setGenre(event.currentTarget.value.trim())}
              />
            </label>
          </Show>
          <Show when={app.favoritesAvailable()}>
            <label class='checkbox-field'>
              <input
                type='checkbox'
                checked={starred()}
                onChange={(event) => setStarred(event.currentTarget.checked)}
              />
              <span>Favorites only</span>
            </label>
            <Select
              label='Minimum song rating'
              options={ratings}
              value={rating()}
              onChange={setRating}
            />
          </Show>
        </div>
        <SongTable songs={songs.state.data?.items ?? []} label='Songs' />
        <PageFooter
          state={songs.state}
          label='songs'
          more={songs.more}
          retry={songs.refresh}
        />
      </div>
    </Screen>
  );
}
