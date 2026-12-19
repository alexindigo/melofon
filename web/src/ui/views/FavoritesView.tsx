import {
  CatalogScope,
  PageFooter,
  usePage,
} from '../components/LibraryParts.tsx';
import {
  AlbumResults,
  ArtistResults,
  ResultSection,
} from '../components/MediaResults.tsx';
import { SongTable } from '../components/SongTable.tsx';
import { useApp } from '../context.ts';
import { Screen } from '../primitives/Screen.tsx';

export function FavoritesView() {
  const app = useApp();
  const filter = () => ({ libraryIds: app.scope(), isStarred: true });
  const albums = usePage(() =>
    app.catalog.albums({ ...filter(), sort: 'name' })
  );
  const artists = usePage(() => app.catalog.artists(filter()));
  const songs = usePage(() => app.catalog.songs(filter()));

  return (
    <Screen title='Favorites' tools={<CatalogScope />}>
      <div class='catalog-scroll detail-body'>
        <ResultSection title='Albums'>
          <AlbumResults items={albums.state.data?.items ?? []} />
          <PageFooter
            state={albums.state}
            label='favorite albums'
            more={albums.more}
            retry={albums.refresh}
          />
        </ResultSection>
        <ResultSection title='Artists'>
          <ArtistResults items={artists.state.data?.items ?? []} />
          <PageFooter
            state={artists.state}
            label='favorite artists'
            more={artists.more}
            retry={artists.refresh}
          />
        </ResultSection>
        <ResultSection title='Songs'>
          <SongTable
            songs={songs.state.data?.items ?? []}
            label='Favorite songs'
          />
          <PageFooter
            state={songs.state}
            label='favorite songs'
            more={songs.more}
            retry={songs.refresh}
          />
        </ResultSection>
      </div>
    </Screen>
  );
}
