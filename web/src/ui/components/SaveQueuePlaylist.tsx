import { createSignal, Show } from 'solid-js';
import type { PlaybackTarget } from '../../protocol/playback.ts';
import { useApp } from '../context.ts';
import { IconButton } from '../primitives/Button.tsx';
import { PlaylistDialog } from './PlaylistDialog.tsx';

export function SaveQueuePlaylist(props: { target: PlaybackTarget }) {
  const app = useApp();
  const [request, setRequest] = createSignal<{
    opener: HTMLElement;
    queue(signal: AbortSignal): Promise<string[]>;
  }>();
  return (
    <>
      <Show
        when={app.playlists.canCreate() && props.target.state.hasQueueItems}
      >
        <IconButton
          icon='playlist'
          label='Save queue as playlist'
          onClick={(event) => {
            const queue = props.target.captureQueueSongs();
            if (queue) setRequest({ opener: event.currentTarget, queue });
          }}
        />
      </Show>
      <Show when={request()} keyed>
        {(current) => (
          <PlaylistDialog
            {...current}
            dismiss={() => setRequest(undefined)}
          />
        )}
      </Show>
    </>
  );
}
