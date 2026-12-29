import { For } from 'solid-js';
import { durationText } from '../../client/library-display.ts';
import { PageFooter, RouteLink } from '../components/LibraryParts.tsx';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Screen } from '../primitives/Screen.tsx';

export function PlaylistsView() {
  const { playlists: { list } } = useApp();
  return (
    <Screen title='Playlists'>
      <div class='catalog-scroll detail-body'>
        <ul class='collection-list'>
          <For each={list.state.data?.items} keyed={(playlist) => playlist.id}>
            {(playlist) => (
              <li class='collection-row'>
                <ArtworkImage artwork={playlist().artwork} size={64} />
                <div class='collection-row-facts'>
                  <RouteLink
                    class='line-label'
                    title={playlist().name}
                    route={{ section: 'playlists', id: playlist().id }}
                  >
                    {playlist().name}
                  </RouteLink>
                  <p class='line-label tnum'>
                    {playlist().songCount} songs,{' '}
                    {durationText(playlist().durationMs)} ·{' '}
                    {playlist().owner.username}
                  </p>
                </div>
              </li>
            )}
          </For>
        </ul>
        <PageFooter
          state={list.state}
          label='playlists'
          retry={list.refresh}
          more={list.more}
        />
      </div>
    </Screen>
  );
}
