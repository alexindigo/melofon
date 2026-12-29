import { For, Show } from 'solid-js';
import type { ArtistInfo } from '../../protocol/catalog.ts';
import { ArtistCard } from '../components/ArtistCard.tsx';
import {
  CatalogScope,
  MediaItemActions,
  PageFooter,
  ResultsStatus,
  RouteLink,
  usePage,
  useResource,
} from '../components/LibraryParts.tsx';
import { SongTable } from '../components/SongTable.tsx';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Screen } from '../primitives/Screen.tsx';
import { AlbumCard } from '../components/AlbumCard.tsx';

function presentArtist(artist: ArtistInfo['similarArtists'][number]) {
  return artist.present && artist;
}

export function ArtistDetailView(props: { id: string }) {
  const app = useApp();
  const artist = useResource(() => {
    const id = props.id;
    const scope = app.scope();
    return (signal) => app.catalog.artist(id, scope, signal);
  });
  const albums = usePage(() => app.catalog.artistAlbums(props.id, app.scope()));
  const info = useResource(() => {
    const id = props.id;
    const scope = app.scope();
    return (signal) => app.catalog.artistInfo(id, scope, signal);
  });
  const songs = useResource(() => {
    const id = props.id;
    const scope = app.scope();
    return (signal) => app.catalog.topSongs(id, scope, signal);
  });
  return (
    <Screen
      title={artist.state.data?.label ?? 'Artist'}
      tools={<CatalogScope />}
    >
      <div class='catalog-scroll detail-body'>
        <nav aria-label='Artist path'>
          <RouteLink route={{ section: 'library', view: 'artists' }}>
            Artists
          </RouteLink>
        </nav>
        <ResultsStatus
          busy={artist.state.busy}
          error={artist.state.error}
          empty={false}
          label='artist'
          retry={artist.refresh}
        />
        <Show when={artist.state.data}>
          {(data) => (
            <div class='media-summary'>
              <ArtworkImage artwork={data().artwork} size={320} />
              <p>{data().albumCount} albums</p>
              <MediaItemActions
                item={{ kind: 'artist', id: data().id }}
                title={data().label}
                personal={data().personal}
              />
            </div>
          )}
        </Show>
        <ResultsStatus
          busy={info.state.busy}
          error={info.state.error}
          empty={false}
          label='artist information'
          retry={info.refresh}
        />
        <Show when={info.state.data?.biography}>
          {(biography) => (
            <section class='catalog-group'>
              <h2>Biography</h2>
              <p class='biography'>{biography().text}</p>
            </section>
          )}
        </Show>
        <section class='catalog-group'>
          <h2>Albums</h2>
          <div class='album-card-row'>
            <For each={albums.state.data?.items} keyed={(album) => album.id}>
              {(album) => <AlbumCard album={album()} />}
            </For>
          </div>
          <PageFooter
            state={albums.state}
            label='albums'
            more={albums.more}
            retry={albums.refresh}
          />
        </section>
        <section class='catalog-group'>
          <h2>Top songs</h2>
          <SongTable songs={songs.state.data ?? []} label='Top songs' />
          <ResultsStatus
            busy={songs.state.busy}
            error={songs.state.error}
            empty={!songs.state.data?.length}
            label='top songs'
            retry={songs.refresh}
          />
        </section>
        <Show when={info.state.data?.similarArtists.length}>
          <section class='catalog-group'>
            <h2>Similar artists</h2>
            <div class='artist-grid'>
              <For
                each={info.state.data?.similarArtists}
                keyed={(artist) => artist.present ? artist.id : artist.name}
              >
                {(artist) => (
                  <Show
                    when={presentArtist(artist())}
                    fallback={<p>{artist().name}</p>}
                  >
                    {(present) => <ArtistCard artist={present()} />}
                  </Show>
                )}
              </For>
            </div>
          </section>
        </Show>
      </div>
    </Screen>
  );
}
