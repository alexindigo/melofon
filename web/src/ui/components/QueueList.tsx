import { createMemo, For, Show } from 'solid-js';
import { durationText } from '../../client/library-display.ts';
import { playbackArtist, playbackTitle } from '../../client/players.ts';
import {
  queueLabel,
  queueMovePosition,
  queueRows,
} from '../../client/queue.ts';
import type { QueueItem } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { Menu } from '../primitives/Menu.tsx';
import { PlaybackArtwork } from './PlaybackArtwork.tsx';
import { QueueMenu } from './QueueMenu.tsx';

function QueueRow(
  props: { item: QueueItem; index: number; rows: QueueItem[] },
) {
  const { queue, reportError } = useApp();
  const title = () => playbackTitle(props.item);
  const artist = () => playbackArtist(props.item);
  const duration = () =>
    props.item.kind === 'song'
      ? props.item.song.durationMs
      : props.item.media.durationMs;
  const positionFor = (to: 'up' | 'down' | 'next') =>
    queueMovePosition(props.rows, props.index, to);
  function move(to: 'up' | 'down' | 'next', close: () => void): void {
    const position = positionFor(to);
    if (position === undefined) return;
    close();
    void queue.move(props.item.entryId, position)?.catch(reportError);
  }
  return (
    <li
      class={['queue-row', { 'is-up-next': props.index === 0 }]}
      data-entry={props.item.entryId}
    >
      <PlaybackArtwork size={128} media={props.item.reference} />
      <div class='now-playing-track-labels'>
        <span class='line-label' title={title()}>{title()}</span>
        <Show when={artist()}>
          {(name) => <span class='line-label' title={name()}>{name()}</span>}
        </Show>
      </div>
      <span class='queue-duration tnum'>
        {duration() === null ? '' : durationText(duration()!)}
      </span>
      <Menu
        icon='dots'
        label={`Queue actions for ${title()}`}
        title={title()}
        panelClass='queue-row-menu'
      >
        {(close) => (
          <>
            <button
              class='menu-action'
              type='button'
              disabled={queue.state.writing || positionFor('up') === undefined}
              onClick={() => move('up', close)}
            >
              Move up
            </button>
            <button
              class='menu-action'
              type='button'
              disabled={queue.state.writing ||
                positionFor('down') === undefined}
              onClick={() => move('down', close)}
            >
              Move down
            </button>
            <button
              class='menu-action'
              type='button'
              disabled={queue.state.writing ||
                positionFor('next') === undefined}
              onClick={() => move('next', close)}
            >
              Move to next
            </button>
            <button
              class='menu-action'
              type='button'
              disabled={queue.state.writing}
              onClick={() => {
                close();
                void queue.remove(props.item.entryId).catch(reportError);
              }}
            >
              Remove from queue
            </button>
          </>
        )}
      </Menu>
    </li>
  );
}

export function QueueList() {
  const { queue, players } = useApp();
  const rows = createMemo(() => queueRows(queue.state.page));
  const label = () => queueLabel(players.state.player);
  const more = () => {
    const page = queue.state.page;
    return page && page.items.length < page.total;
  };
  return (
    <section class='playback-queue' aria-label={label()}>
      <header class='playback-section-heading'>
        <h3>{label()}</h3>
        <Show when={players.state.selectedId} keyed>
          {(_) => <QueueMenu hasItems={!!queue.state.page?.total} />}
        </Show>
      </header>
      <Show when={queue.state.conflicted}>
        <p role='status' class='playback-empty'>
          The queue changed. Review the updated order.
        </p>
      </Show>
      <div class='queue-scroll'>
        <Show
          when={!queue.state.error}
          fallback={
            <button
              type='button'
              class='secondary-action'
              onClick={() => void queue.refresh()}
            >
              Retry queue
            </button>
          }
        >
          <ol class='queue-items'>
            <For
              each={rows().map((item) => item.entryId)}
              fallback={
                <li class='playback-empty'>
                  {queue.state.loading ? 'Loading queue...' : 'Nothing queued.'}
                </li>
              }
            >
              {(id, index) => {
                const item = () => rows().find((row) => row.entryId === id);
                return (
                  <Show when={item()}>
                    {(entry) => (
                      <QueueRow item={entry()} index={index()} rows={rows()} />
                    )}
                  </Show>
                );
              }}
            </For>
          </ol>
          <Show when={more()}>
            <button
              class='secondary-action queue-more'
              type='button'
              disabled={queue.state.loading}
              onClick={() => void queue.more()}
            >
              Load more
            </button>
          </Show>
        </Show>
      </div>
    </section>
  );
}
