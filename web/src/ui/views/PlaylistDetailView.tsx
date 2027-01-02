import {
  type ComponentProps,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
  Show,
} from 'solid-js';
import type { Playlist, Song } from '../../protocol/types.ts';
import { createListEdits, type Entry } from '../../client/list-edits.ts';
import { durationText } from '../../client/library-display.ts';
import { type MediaAction, mediaActions } from '../../client/media-actions.ts';
import { conflictMessage } from '../../client/playlists.ts';
import { CollectionDialog } from '../components/CollectionDialog.tsx';
import { DetailScreen } from '../components/DetailScreen.tsx';
import {
  PageFooter,
  ResultsStatus,
  usePage,
  useResource,
} from '../components/LibraryParts.tsx';
import { PlaylistDialog } from '../components/PlaylistDialog.tsx';
import { SongTable } from '../components/SongTable.tsx';
import { useApp } from '../context.ts';
import { MediaExports } from '../components/MediaExports.tsx';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Button } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';

export function PlaylistDetailView(props: { id: string }) {
  const app = useApp();
  const { playlists } = app;
  const detail = useResource(() => {
    const id = props.id;
    return (signal) => playlists.detail(id, signal);
  }, playlists);
  const songs = usePage(() => playlists.songs(props.id), playlists);
  const [dialog, setDialog] = createSignal<
    { kind: 'edit' | 'delete'; opener: HTMLElement; playlist: Playlist }
  >();
  const [from, setFrom] = createSignal<Entry>();
  const [over, setOver] = createSignal<number>();
  const [writing, setWriting] = createSignal(false);
  const [error, setError] = createSignal('');
  let pending: AbortController | undefined;
  let focusRow: number | undefined;
  let tableArea: HTMLDivElement | undefined;
  const instructions = createUniqueId();
  const grips = new Map<() => number, HTMLButtonElement>();
  const editable = createMemo(() =>
    !!detail.state.data && playlists.canEdit(detail.state.data)
  );
  const rowBusy = () => !!songs.state.error;
  const settled = () =>
    !writing() && !songs.state.busy && !detail.state.busy && !rowBusy();
  const edits = createListEdits({
    shown: () => songs.state.data,
    settled,
    save: changeOrder,
    changed: () => setError(conflictMessage),
  });

  function playPlaylist(action: MediaAction, playlist: Playlist) {
    void app.runMediaAction(action, { kind: 'playlist', id: playlist.id }, []);
  }

  function resetDrag() {
    setFrom(undefined);
    setOver(undefined);
  }
  createEffect(() => [songs.state.data, settled()], () => {
    restoreFocus();
    void edits.resume();
  });
  onCleanup(() => pending?.abort());

  /** A row which is moved or removed loses the focus. */
  function restoreFocus() {
    if (document.activeElement !== document.body) return;
    if (focusRow === undefined) return;
    const last = (songs.state.data?.items.length ?? 0) - 1;
    const position = Math.min(focusRow, last);
    const grip = [...grips].find(([at]) => at() === position)?.[1];
    (grip ?? tableArea)?.focus({ preventScroll: true });
  }

  async function changeOrder(index: number, to?: number): Promise<boolean> {
    const playlist = detail.state.data;
    const page = songs.state.data;
    if (!editable() || !playlist || !page) return false;
    if (tableArea?.contains(document.activeElement)) focusRow = to ?? index;
    const request = pending = new AbortController();
    setWriting(true);
    setError('');
    try {
      if (to === undefined) {
        await playlists.removeSong(
          playlist,
          page,
          page.offset + index,
          request.signal,
        );
      } else {
        await playlists.reorder(
          playlist,
          page,
          page.offset + index,
          page.offset + to,
          request.signal,
        );
      }
      return true;
    } catch (failure) {
      if (!request.signal.aborted) {
        setError(
          failure instanceof Error
            ? failure.message
            : 'Could not change playlist order.',
        );
      }
      return false;
    } finally {
      if (!request.signal.aborted) {
        setWriting(false);
        restoreFocus();
        focusRow = undefined;
      }
    }
  }

  function rowActions(song: () => Song, index: () => number) {
    onCleanup(() => grips.delete(index));
    return (
      <>
        <button
          ref={(button) => grips.set(index, button)}
          class='icon-button playlist-grip'
          type='button'
          aria-label={`Reorder ${song().label} at position ${index() + 1}`}
          aria-describedby={instructions}
          title='Drag, or use Up and Down arrows to move'
          aria-disabled={rowBusy() ? 'true' : 'false'}
          draggable={rowBusy() ? 'false' : 'true'}
          onDragStart={(event) => {
            if (rowBusy()) return event.preventDefault();
            event.dataTransfer?.setData('text/plain', String(index()));
            setFrom(edits.at(index()));
          }}
          onDragEnd={resetDrag}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            edits.step(index(), event.key === 'ArrowUp' ? -1 : 1);
          }}
        >
          <Icon name='grip' />
        </button>
        <button
          class='icon-button'
          type='button'
          disabled={rowBusy()}
          aria-label={`Remove ${song().label} at position ${index() + 1}`}
          title='Remove from playlist'
          onClick={() => edits.remove(index())}
        >
          <Icon name='close' />
        </button>
      </>
    );
  }

  // One object for all refreshes: another one would draw the buttons again.
  const occurrence: ComponentProps<typeof SongTable>['occurrence'] = {
    target: (index) => over() === index,
    over(event, index) {
      if (from() === undefined || rowBusy()) return;
      event.preventDefault();
      setOver(index);
    },
    drop(event, index) {
      const previous = from();
      if (previous === undefined) return;
      event.preventDefault();
      resetDrag();
      edits.move(previous, index);
    },
    actions: rowActions,
  };

  return (
    <DetailScreen
      title={detail.state.data?.name ?? 'Playlist'}
      back={{ route: { section: 'playlists' }, label: 'All playlists' }}
      tools={
        <Show when={detail.state.data}>
          {(playlist) => (
            <>
              <Show when={playlists.exportLink(playlist().id)}>
                {(href) => (
                  <a
                    class='secondary-action collection-link-button'
                    href={href()}
                    download
                  >
                    Export M3U
                  </a>
                )}
              </Show>
              <Show when={editable()}>
                <Button
                  onClick={(event) =>
                    setDialog({
                      kind: 'edit',
                      opener: event.currentTarget,
                      playlist: playlist(),
                    })}
                >
                  Edit playlist
                </Button>
                <Button
                  onClick={(event) =>
                    setDialog({
                      kind: 'delete',
                      opener: event.currentTarget,
                      playlist: playlist(),
                    })}
                >
                  Delete playlist
                </Button>
              </Show>
              <MediaExports
                kind='playlist'
                id={playlist().id}
                title={playlist().name}
              />
            </>
          )}
        </Show>
      }
    >
      <div class='catalog-scroll detail-body'>
        <ResultsStatus
          busy={detail.state.busy}
          error={detail.state.error}
          empty={false}
          label='playlist'
          retry={detail.refresh}
        />
        <Show when={detail.state.data}>
          {(playlist) => (
            <>
              <div class='media-summary'>
                <ArtworkImage artwork={playlist().artwork} size={320} />
                <div class='media-summary-facts'>
                  <p>
                    {playlist().isPublic ? 'Public' : 'Private'} ·{' '}
                    {playlist().owner.username}
                  </p>
                  <p class='tnum'>
                    {playlist().songCount} songs,{' '}
                    {durationText(playlist().durationMs)}
                  </p>
                  <Show when={playlist().comment}>
                    {(comment) => (
                      <p class='collection-description'>{comment()}</p>
                    )}
                  </Show>
                  <div class='playlist-playback'>
                    <Button
                      variant='primary'
                      disabled={!playlist().songCount}
                      onClick={() => playPlaylist('play', playlist())}
                    >
                      <Icon name='play' />
                      {mediaActions.play.label}
                    </Button>
                    <Button
                      disabled={!playlist().songCount}
                      onClick={() => playPlaylist('end', playlist())}
                    >
                      {mediaActions.end.label}
                    </Button>
                  </div>
                </div>
              </div>
              <Show when={error()}>
                {(message) => <p class='auth-error' role='alert'>{message()}
                </p>}
              </Show>
              <Show when={editable() && songs.state.data?.items.length}>
                <p id={instructions} class='collection-instruction'>
                  Drag a handle or press Up or Down on it to reorder tracks.
                </p>
              </Show>
              <div ref={tableArea} tabindex={-1}>
                <SongTable
                  songs={songs.state.data?.items ?? []}
                  label='Playlist tracks'
                  scope={[]}
                  occurrence={editable() ? occurrence : undefined}
                />
              </div>
              <PageFooter
                state={songs.state}
                label='songs'
                retry={songs.refresh}
                more={songs.more}
              />
              <Show when={dialog()} keyed>
                {(request) =>
                  request.kind === 'edit'
                    ? (
                      <PlaylistDialog
                        playlist={request.playlist}
                        opener={request.opener}
                        dismiss={() => setDialog(undefined)}
                      />
                    )
                    : (
                      <CollectionDialog
                        title='Delete playlist'
                        opener={request.opener}
                        action='Delete playlist'
                        dismiss={() => setDialog(undefined)}
                        save={(_, signal) =>
                          playlists.remove(request.playlist, signal)}
                        saved={() => app.navigate({ section: 'playlists' })}
                      >
                        <p>
                          Delete{' '}
                          {request.playlist.name}? The songs will stay in your
                          library.
                        </p>
                      </CollectionDialog>
                    )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </DetailScreen>
  );
}
