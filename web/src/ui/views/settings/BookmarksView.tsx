import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { durationText } from '../../../client/library-display.ts';
import type { Bookmark } from '../../../protocol/types.ts';
import { PageFooter, RouteLink } from '../../components/LibraryParts.tsx';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { AccountConfirm } from './AccountConfirm.tsx';

export function BookmarksView() {
  const { bookmarks } = useApp();
  const page = bookmarks.open();
  const byId = createMemo(() =>
    new Map(page.state.data?.items.map((row) => [row.songId, row]))
  );
  const [removal, setRemoval] = createSignal<
    { bookmark: Bookmark; opener: HTMLElement }
  >();
  onCleanup(page.dispose);

  return (
    <section class='settings-card' aria-label='Saved bookmarks'>
      <h2>Saved bookmarks</h2>
      <p class='settings-secondary'>
        Save a listening position from the bookmark menu in Now Playing.
      </p>
      <ul class='collection-list' aria-label='Bookmarks'>
        <For each={[...byId().keys()]}>
          {(id) => (
            <Show when={byId().get(id)}>
              {(saved) => (
                <li class='collection-row share-row'>
                  <div class='collection-row-facts'>
                    <strong>{saved().song.title}</strong>
                    <p class='settings-secondary'>
                      {saved().song.artistLabel} ·{' '}
                      {durationText(saved().positionMs)}
                    </p>
                    <Show when={saved().comment}>
                      {(comment) => <p>{comment()}</p>}
                    </Show>
                  </div>
                  <div class='settings-action-row'>
                    <Show when={saved().song.albumId}>
                      {(album) => (
                        <RouteLink
                          route={{
                            section: 'library',
                            view: 'albums',
                            id: album(),
                          }}
                        >
                          Open album
                        </RouteLink>
                      )}
                    </Show>
                    <Button
                      onClick={(event) =>
                        setRemoval({
                          bookmark: saved(),
                          opener: event.currentTarget,
                        })}
                    >
                      Remove bookmark
                    </Button>
                  </div>
                </li>
              )}
            </Show>
          )}
        </For>
      </ul>
      <PageFooter
        state={page.state}
        label='bookmarks'
        retry={page.refresh}
        more={page.more}
      />
      <Show when={removal()} keyed>
        {(request) => (
          <AccountConfirm
            title='Remove bookmark?'
            accept='Remove bookmark'
            opener={request.opener}
            dismiss={() => setRemoval(undefined)}
            run={() => bookmarks.removeSaved(request.bookmark.songId)}
          >
            Remove the saved position for {request.bookmark.song.title}.
          </AccountConfirm>
        )}
      </Show>
    </section>
  );
}
