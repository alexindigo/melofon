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
import { queueDragPointer } from './queue-drag-pointer.ts';
import { queueFocusIntent } from './queue-focus.ts';
import { QueueMenu } from './QueueMenu.tsx';
import { SaveQueuePlaylist } from './SaveQueuePlaylist.tsx';

function QueueRow(
  props: {
    item: QueueItem;
    index: number;
    rows: QueueItem[];
    reorder?: boolean;
    queue: PlaybackQueue;
    target: string | undefined;
    aim(id?: string): void;
    registerGrip(id: string, grip: HTMLButtonElement): () => void;
    moveByKeyboard(id: string, position: number, grip: HTMLButtonElement): void;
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
  const drag = queueDragPointer(() =>
    queue.state.dragging === props.item.entryId
  );
  let releaseGrip: (() => void) | undefined;
  function bindGrip(grip: HTMLButtonElement): void {
    releaseGrip?.();
    releaseGrip = props.registerGrip(props.item.entryId, grip);
  }
  onCleanup(() => {
    cancelDrag();
    releaseGrip?.();
  });
  function move(to: 'up' | 'down' | 'next', close: () => void): void {
    const position = positionFor(to);
    if (position === undefined) return;
    close();
    void queue.move(
      props.item.entryId,
      position,
      to === 'next' ? to : undefined,
    )
      ?.catch(reportError);
  }
  function hitRow(event: PointerEvent): string | undefined {
    const list = (event.currentTarget as HTMLElement).closest('.queue-items');
    const row = document.elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('.queue-row');
    return row?.parentElement === list ? row?.dataset.entry : undefined;
  }
  function startDrag(event: PointerEvent): void {
    if (event.button !== 0 || !event.isPrimary || queue.state.dragging) return;
    if (
      !drag.begin(event.pointerId, () => queue.beginDrag(props.item.entryId))
    ) {
      return;
    }
    props.aim();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function aimDrag(event: PointerEvent): void {
    if (drag.owns(event.pointerId)) props.aim(hitRow(event));
  }
  function finishDrag(event: PointerEvent): void {
    if (!drag.end(event.pointerId)) return;
    props.aim();
    const target = hitRow(event);
    if (target) void queue.drop(target)?.catch(reportError);
    else queue.cancelDrag();
  }
  function cancelDrag(event?: PointerEvent): void {
    if (!drag.end(event?.pointerId)) return;
    queue.cancelDrag();
    props.aim();
  }
  function reorderKey(event: KeyboardEvent): void {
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
    props.moveByKeyboard(
      props.item.entryId,
      position,
      event.currentTarget as HTMLButtonElement,
    );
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
      <PlaybackArtwork
        size={128}
        media={props.item.reference}
        artwork={props.item.kind === 'song'
          ? props.item.song.artwork
          : undefined}
      />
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
          ref={bindGrip}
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
  const { reportError } = useApp();
  const { queue } = props.target;
  const rows = createMemo(() => queueRows(queue.state.page));
  const label = () => queueLabel(props.target.state.player);
  const [target, setTarget] = createSignal<string>();
  const grips = new Map<string, HTMLButtonElement>();
  let heading!: HTMLHeadingElement;
  let cancelFocusRestore: (() => void) | undefined;
  onCleanup(() => {
    cancelFocusRestore?.();
    queue.cancelDrag();
  });

  function registerGrip(id: string, grip: HTMLButtonElement): () => void {
    grips.set(id, grip);
    return function unregisterGrip(): void {
      if (grips.get(id) === grip) grips.delete(id);
    };
  }

  async function moveByKeyboard(
    id: string,
    position: number,
    grip: HTMLButtonElement,
  ): Promise<void> {
    cancelFocusRestore?.();
    const player = props.target.state.selectedId;
    const intent = queueFocusIntent<Element>(
      id,
      grip,
      document.activeElement,
    );
    function cancelRestore(): void {
      intent.cancel();
      document.removeEventListener('focusin', trackFocus);
      if (cancelFocusRestore === cancelRestore) cancelFocusRestore = undefined;
    }
    function trackFocus(event: FocusEvent): void {
      const target = event.target;
      if (target instanceof Element && target !== document.body) {
        intent.focusChanged(target);
      }
    }
    function findGrip(id: string): HTMLButtonElement | undefined {
      const replacement = grips.get(id);
      return replacement?.isConnected ? replacement : undefined;
    }
    if (document.activeElement === grip) {
      cancelFocusRestore = cancelRestore;
      document.addEventListener('focusin', trackFocus);
    }

    try {
      if (await queue.move(id, position) === undefined) cancelRestore();
    } catch (error) {
      reportError(error);
    } finally {
      // The list survives a conflict reload, but its rows (and grips) don't.
      // Resolve the occurrence in the rendered list, not the old DOM node.
      if (cancelFocusRestore === cancelRestore) {
        requestAnimationFrame(function restoreGripFocus() {
          if (cancelFocusRestore !== cancelRestore) return;
          const active = document.activeElement;
          const element = props.target.state.selectedId === player
            ? intent.destination(
              active === document.body ? null : active,
              findGrip,
              heading,
            )
            : undefined;
          cancelRestore();
          if (element instanceof HTMLElement) {
            element.focus({ preventScroll: true });
          }
        });
      }
    }
  }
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
        <h3 ref={heading} tabindex={-1}>{label()}</h3>
        <SaveQueuePlaylist target={props.target} />
        <Show
          when={props.target.kind === 'household' &&
            props.target.state.selectedId}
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
                        registerGrip={registerGrip}
                        moveByKeyboard={moveByKeyboard}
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
