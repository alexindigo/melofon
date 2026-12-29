import { For, Show } from 'solid-js';
import { groupDiscs } from '../../client/catalog.ts';
import { durationText } from '../../client/library-display.ts';
import {
  ArtistLink,
  CatalogScope,
  MediaItemActions,
  ResultsStatus,
  RouteLink,
  useResource,
} from '../components/LibraryParts.tsx';
import { SongTable } from '../components/SongTable.tsx';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Screen } from '../primitives/Screen.tsx';

export function AlbumDetailView(props: { id: string }) {
  const app = useApp();
  const album = useResource(() => {
    const id = props.id;
    const scope = app.scope();
    return (signal) => app.catalog.album(id, scope, signal);
  });
  return (
    <Screen title={album.state.data?.label ?? 'Album'} tools={<CatalogScope />}>
      <div class='catalog-scroll detail-body'>
        <nav aria-label='Album path'>
          <RouteLink route={{ section: 'library', view: 'albums' }}>
            Albums
          </RouteLink>
        </nav>
        <ResultsStatus
          busy={album.state.busy}
          error={album.state.error}
          empty={false}
          label='album'
          retry={album.refresh}
        />
        <Show when={album.state.data}>
          {(data) => (
            <>
              <div class='media-summary'>
                <ArtworkImage
                  artwork={data().artwork}
                  size={320}
                  playing={app.playing()?.albumId === data().id}
                />
                <div class='media-summary-facts'>
                  <ArtistLink id={data().artistId} label={data().artistLabel} />
                  <p>{data().year ?? 'Year unknown'}</p>
                  <p>
                    {data().songCount} songs, {durationText(data().durationMs)}
                  </p>
                </div>
                <MediaItemActions
                  item={{ kind: 'album', id: data().id }}
                  title={data().label}
                  personal={data().personal}
                />
              </div>
              <For
                each={groupDiscs(data())}
                keyed={(disc) => disc.disc}
              >
                {(disc) => (
                  <section class='catalog-group'>
                    <h2>{disc().title ?? `Disc ${disc().disc}`}</h2>
                    <SongTable
                      songs={disc().songs}
                      label={disc().title ?? `Disc ${disc().disc}`}
                      trackNumbers
                    />
                  </section>
                )}
              </For>
            </>
          )}
        </Show>
      </div>
    </Screen>
  );
}
