import { createMemo, createSignal, For, Show } from 'solid-js';
import type { Playlist } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { CollectionDialog } from './CollectionDialog.tsx';
import { PageFooter } from './PageFooter.tsx';

export function AddToPlaylistMenu(props: {
  opener: HTMLElement;
  dismiss(): void;
  songs(signal: AbortSignal): Promise<string[]>;
}) {
  const app = useApp();
  const { playlists } = app;
  const editable = createMemo(() =>
    playlists.list.state.data?.items.filter(playlists.canEdit) ?? []
  );
  const [destination, setDestination] = createSignal<Playlist>();
  return (
    <CollectionDialog
      title='Add to playlist'
      opener={props.opener}
      action='Add songs'
      dismiss={props.dismiss}
      save={async (_, signal) => {
        const playlist = destination();
        if (!playlist) throw new Error('Choose a playlist.');
        const songs = await props.songs(signal);
        await playlists.append(playlist, songs, signal);
        app.setNotice(`Added to ${playlist.name}.`);
      }}
    >
      <Show
        when={editable().length}
        fallback={
          <p>
            No editable playlists on this page. Create one from the sidebar.
          </p>
        }
      >
        <For each={editable()} keyed={(playlist) => playlist.id}>
          {(playlist) => (
            <label class='checkbox-field'>
              <input
                type='radio'
                name='destination'
                required
                value={playlist().id}
                checked={destination()?.id === playlist().id}
                onChange={() => setDestination(playlist())}
              />
              {playlist().name}
            </label>
          )}
        </For>
      </Show>
      <PageFooter
        state={playlists.list.state}
        label='playlists'
        more={playlists.list.more}
        retry={playlists.list.refresh}
      />
    </CollectionDialog>
  );
}
