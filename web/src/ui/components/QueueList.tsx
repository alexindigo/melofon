import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { durationText } from '../../client/library-display.ts';
import { playbackArtist, playbackTitle } from '../../client/players.ts';
import {
  queueLabel,
  queueMovePosition,
  queueRows,
} from '../../client/queue.ts';
import type { QueueItem } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import type { PlaybackQueue, PlaybackTarget } from '../../protocol/playback.ts';
import { Icon } from '../primitives/Icon.tsx';
import { Menu } from '../primitives/Menu.tsx';
import { PlaybackArtwork } from './PlaybackArtwork.tsx';
import { QueueMenu } from './QueueMenu.tsx';

function QueueRow(
  props: {
    item: QueueItem;
    index: number;
    rows: QueueItem[];
    reorder?: boolean;
    queue: PlaybackQueue;
    target: string | undefined;
    aim(id?: string): void;
  },
) {
  const { reportError } = useApp();
  const queue = props.queue;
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
  function hitRow(event: PointerEvent): string | undefined {
    const list = (event.currentTarget as HTMLElement).closest('.queue-items');
    const row = document.elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('.queue-row');
    return row?.parentElement === list ? row?.dataset.entry : undefined;
  }
  function startDrag(event: PointerEvent): void {
    if (event.button !== 0 || !event.isPrimary) return;
    if (!queue.beginDrag(props.item.entryId)) return;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function aimDrag(event: PointerEvent): void {
    if (queue.state.dragging === props.item.entryId) props.aim(hitRow(event));
  }
  function finishDrag(event: PointerEvent): void {
    if (queue.state.dragging !== props.item.entryId) return;
    props.aim();
    const target = hitRow(event);
    if (target) void queue.drop(target)?.catch(reportError);
    else queue.cancelDrag();
  }
  function cancelDrag(): void {
    if (queue.state.dragging === props.item.entryId) queue.cancelDrag();
    props.aim();
  }
  async function reorderKey(event: KeyboardEvent): Promise<void> {
    if (event.key === 'Escape' && queue.state.dragging === props.item.entryId) {
      event.preventDefault();
      cancelDrag();
      return;
    }
    const to = event.key === 'ArrowUp'
      ? 'up'
      : event.key === 'ArrowDown'
      ? 'down'
      : undefined;
    if (!to) return;
    event.preventDefault();
    if (queue.state.writing || queue.state.dragging) return;
    const position = positionFor(to);
    if (position === undefined) return;
    const grip = event.currentTarget as HTMLButtonElement;
    const hadFocus = document.activeElement === grip;
    try {
      await queue.move(props.item.entryId, position);
    } catch (error) {
      reportError(error);
    } finally {
      // Let the keyed DOM reorder render before checking focus. The model's
      // write can finish before Solid moves the node and Chromium blurs it.
      if (hadFocus) {
        requestAnimationFrame(function restoreGripFocus() {
          if (grip.isConnected && document.activeElement === document.body) {
            grip.focus({ preventScroll: true });
          }
        });
      }
    }
  }
  return (
    <li
      class={['queue-row', {
        'is-up-next': props.index === 0,
        'is-dragging': queue.state.dragging === props.item.entryId,
        'is-drop-target': !!queue.state.dragging &&
          queue.state.dragging !== props.item.entryId &&
          props.target === props.item.entryId,
      }]}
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
      <Show when={props.reorder}>
        <button
          class='queue-grip icon-button'
          type='button'
          aria-label={`Reorder ${title()}`}
          aria-keyshortcuts='ArrowUp ArrowDown'
          aria-disabled={queue.state.writing ? 'true' : 'false'}
          onPointerDown={startDrag}
          onPointerMove={aimDrag}
          onPointerUp={finishDrag}
          onPointerCancel={cancelDrag}
          onLostPointerCapture={cancelDrag}
          onKeyDown={reorderKey}
        >
          <Icon name='grip' />
        </button>
      </Show>
    </li>
  );
}

export function QueueList(props: { reorder?: boolean }) {
  const { playback } = useApp();
  return (
    <Show when={playback()} keyed>
      {(target) => <TargetQueueList target={target} reorder={props.reorder} />}
    </Show>
  );
}

function TargetQueueList(props: {
  target: PlaybackTarget;
  reorder?: boolean;
}) {
  const { queue, state } = props.target;
  const rows = createMemo(() => queueRows(queue.state.page));
  const label = () => queueLabel(props.target.state.player);
  const [target, setTarget] = createSignal<string>();
  onCleanup(() => queue.cancelDrag());
  const more = () => {
    const page = queue.state.page;
    return page && page.items.length < page.total;
  };
  return (
    <section
      class={['playback-queue', { 'can-reorder': props.reorder }]}
      aria-label={label()}
    >
      <header class='playback-section-heading'>
        <h3>{label()}</h3>
        <Show
          when={props.target.kind === 'household' && state.selectedId}
          keyed
        >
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
                      <QueueRow
                        queue={queue}
                        item={entry()}
                        index={index()}
                        rows={rows()}
                        reorder={props.reorder}
                        target={target()}
                        aim={setTarget}
                      />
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
