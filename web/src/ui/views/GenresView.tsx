import { For } from 'solid-js';
import {
  CatalogScope,
  PageFooter,
  RouteLink,
  usePage,
} from '../components/LibraryParts.tsx';
import { useApp } from '../context.ts';
import { Screen } from '../primitives/Screen.tsx';

export function GenresView() {
  const app = useApp();
  const genres = usePage(() => app.catalog.genres(app.scope()));
  return (
    <Screen title='Genres' tools={<CatalogScope />}>
      <div class='catalog-scroll detail-body'>
        <ul class='catalog-directory'>
          <For each={genres.state.data?.items} keyed={(genre) => genre.name}>
            {(genre) => (
              <li>
                <RouteLink
                  route={{
                    section: 'library',
                    view: 'genres',
                    id: genre().name,
                  }}
                  class='line-label'
                  title={genre().name}
                >
                  {genre().name}
                </RouteLink>
                <span class='tnum'>{genre().albumCount} albums</span>
                <span class='tnum'>{genre().songCount} songs</span>
              </li>
            )}
          </For>
        </ul>
        <PageFooter
          state={genres.state}
          label='genres'
          more={genres.more}
          retry={genres.refresh}
        />
      </div>
    </Screen>
  );
}
