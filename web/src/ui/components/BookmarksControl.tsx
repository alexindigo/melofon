import { Show } from 'solid-js';
import { durationText, playerMessage } from '../../client/library-display.ts';
import { useApp } from '../context.ts';
import { Menu } from '../primitives/Menu.tsx';

export function BookmarksControl(props: { songId: string }) {
  const { bookmarks, playback, now, reportError } = useApp();
  const state = () => bookmarks.state;
  const entry = () => state().bookmark;
  const busy = () =>
    state().songId !== props.songId || state().loading || state().writing;
  const seekable = () =>
    !!playback().state.player?.capabilities.isSeekable &&
    !playback().state.busy;

  return (
    <Menu icon='bookmark' label='Bookmark position' title='Bookmark position'>
      {(close) => (
        <>
          <Show when={state().error}>
            <p role='status'>{playerMessage(state().error)}</p>
            <button
              class='menu-action'
              type='button'
              onClick={() => void bookmarks.refresh()}
            >
              Refresh bookmark
            </button>
          </Show>
          <Show when={state().loading}>
            <p role='status'>Loading bookmark...</p>
          </Show>
          <Show when={entry()}>
            {(saved) => (
              <>
                <button
                  class='menu-action'
                  type='button'
                  disabled={busy() || !seekable()}
                  onClick={() => {
                    void playback().seek(saved().positionMs).catch(reportError);
                    close();
                  }}
                >
                  Jump to {durationText(saved().positionMs)}
                </button>
                <button
                  class='menu-action'
                  type='button'
                  disabled={busy()}
                  onClick={() => void bookmarks.remove(props.songId)}
                >
                  Remove bookmark
                </button>
              </>
            )}
          </Show>
          <button
            class='menu-action'
            type='button'
            disabled={busy() || !seekable()}
            onClick={() =>
              void bookmarks.save(props.songId, playback().position(now()))}
          >
            {entry() ? 'Update to current position' : 'Save current position'}
          </button>
        </>
      )}
    </Menu>
  );
}
