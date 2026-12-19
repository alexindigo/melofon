import { createEffect, For, onCleanup, Show } from 'solid-js';
import { loadedCount, searchGroups } from '../../client/search.ts';
import { CatalogScope, ResultsStatus } from '../components/LibraryParts.tsx';
import {
  AlbumResults,
  ArtistResults,
  ResultSection,
} from '../components/MediaResults.tsx';
import { SongTable } from '../components/SongTable.tsx';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { Screen } from '../primitives/Screen.tsx';

const labels = {
  artists: 'Artists',
  albums: 'Albums',
  songs: 'Songs',
} as const;

export function SearchView(props: { query: string }) {
  const app = useApp();
  const search = app.catalog.search();
  createEffect(
    () => ({ query: props.query, scope: app.scope() }),
    ({ query, scope }) => search.set(query, scope),
  );
  onCleanup(search.dispose);

  return (
    <Screen title='Search' tools={<CatalogScope />}>
      <div class='catalog-scroll detail-body'>
        <Show
          when={props.query.trim()}
          fallback={<p>Enter a song, artist or album in Search library.</p>}
        >
          <p class='line-label'>
            Results for <strong>{props.query.trim()}</strong>
          </p>
          <ResultsStatus
            busy={search.state.busy}
            error={search.state.error}
            empty={!!search.state.data &&
              searchGroups.every((group) => !search.state.data?.[group].total)}
            label='search results'
            retry={search.refresh}
          />
          <Show when={search.state.data}>
            {(data) => (
              <For each={searchGroups}>
                {(group) => (
                  <Show when={data()[group].total}>
                    <ResultSection title={labels[group]}>
                      {group === 'artists'
                        ? <ArtistResults items={data().artists.artists} />
                        : group === 'albums'
                        ? <AlbumResults items={data().albums.albums} />
                        : (
                          <SongTable
                            songs={data().songs.songs}
                            label='Matching songs'
                          />
                        )}
                      <Show
                        when={loadedCount(data(), group) < data()[group].total}
                      >
                        <div class='page-footer'>
                          <Button
                            disabled={search.state.busy ||
                              search.state.loading[group]}
                            onClick={() => search.more(group)}
                          >
                            Load more {group}
                          </Button>
                        </div>
                      </Show>
                    </ResultSection>
                  </Show>
                )}
              </For>
            )}
          </Show>
        </Show>
      </div>
    </Screen>
  );
}
