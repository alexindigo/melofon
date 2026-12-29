import { For, Show } from 'solid-js';
import { ArtistCard } from '../components/ArtistCard.tsx';
import {
  CatalogScope,
  PageFooter,
  usePage,
} from '../components/LibraryParts.tsx';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { Screen } from '../primitives/Screen.tsx';

export function ArtistsView() {
  const app = useApp();
  const artists = usePage(() =>
    app.catalog.artists({ libraryIds: app.scope(), index: true })
  );
  let list!: HTMLDivElement;
  function jump(offset: number): void {
    list.scrollTop = 0;
    void artists.jump(offset);
  }
  return (
    <Screen title='Artists' tools={<CatalogScope />}>
      <Show when={artists.state.data?.index?.length}>
        <nav aria-label='Artist index' class='artist-index'>
          <For each={artists.state.data?.index} keyed={(entry) => entry.key}>
            {(entry) => (
              <Button
                aria-label={`Jump to ${entry().label}`}
                disabled={artists.state.busy}
                onClick={() => jump(entry().offset)}
              >
                {entry().label}
              </Button>
            )}
          </For>
        </nav>
      </Show>
      <div class='catalog-scroll' ref={list}>
        <div class='artist-grid'>
          <For each={artists.state.data?.items} keyed={(artist) => artist.id}>
            {(artist) => <ArtistCard artist={artist()} />}
          </For>
        </div>
        <PageFooter
          state={artists.state}
          label='artists'
          more={artists.more}
          retry={artists.refresh}
        />
      </div>
    </Screen>
  );
}
