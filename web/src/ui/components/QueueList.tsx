import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from 'solid-js';
import { createListEdits } from '../../client/list-edits.ts';
import { durationText } from '../../client/library-display.ts';
import {
  playbackArtist,
  playbackCover,
  playbackDuration,
  playbackTitle,
} from '../../client/players.ts';
import {
  queueLabel,
  queueMovePosition,
  queueRows,
  queueWentOn,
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
    edits: ReturnType<typeof createListEdits>;
    refuse(refused: boolean): void;
    target: string | undefined;
    aim(id?: string): void;
    registerGrip(id: string, grip: HTMLButtonElement): () => void;
    moveByKeyboard(row: number, by: number, grip: HTMLButtonElement): void;
  },
) {
  const { queue, edits } = props;
  const title = () => playbackTitle(props.item);
  const artist = () => playbackArtist(props.item);
  const duration = () => playbackDuration(props.item);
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
    // It left the list while it was dragged.
    if (cancelDrag()) props.refuse(true);
    releaseGrip?.();
  });
  function move(to: 'up' | 'down' | 'next', close: () => void): void {
    close();
    props.refuse(false);
    if (to !== 'next') edits.step(props.index, to === 'up' ? -1 : 1);
    else edits.move(edits.at(props.index), 0, to);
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
    props.refuse(false);
    props.aim();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function aimDrag(event: PointerEvent): void {
    if (drag.owns(event.pointerId)) props.aim(hitRow(event));
  }
  function finishDrag(event: PointerEvent): void {
    if (!drag.end(event.pointerId)) return;
    // What is marked counts, even if the rows have moved under the pointer.
    const row = props.rows.findIndex((row) => row.entryId === props.target);
    if (props.target) edits.move(edits.at(props.index), row);
    props.aim();
    queue.cancelDrag();
  }
  function cancelDrag(event?: PointerEvent): boolean {
    if (!drag.end(event?.pointerId)) return false;
    queue.cancelDrag();
    props.aim();
    return true;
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
    if (queue.state.dragging) return;
    props.moveByKeyboard(
      props.index,
      to === 'up' ? -1 : 1,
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
        artwork={playbackCover(props.item)?.artwork}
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
              disabled={positionFor('up') === undefined}
              onClick={() => move('up', close)}
            >
              Move up
            </button>
            <button
              class='menu-action'
              type='button'
              disabled={positionFor('down') === undefined}
              onClick={() => move('down', close)}
            >
              Move down
            </button>
            <button
              class='menu-action'
              type='button'
              disabled={positionFor('next') === undefined}
              onClick={() => move('next', close)}
            >
              Move to next
            </button>
            <button
              class='menu-action'
              type='button'
              onClick={() => {
                close();
                props.refuse(false);
                edits.remove(props.index);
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
  let focus: ReturnType<typeof queueFocusIntent<Element>> | undefined;
  onCleanup(() => queue.cancelDrag());
  const [refused, refuse] = createSignal(false);
  const settled = () => !queue.state.writing && !queue.state.loading;
  const edits = createListEdits({
    unique: true,
    shown() {
      const items = queueRows(queue.state.page).map((row) => ({
        id: row.entryId,
      }));
      return { items, total: items.length };
    },
    settled,
    async save(from, to, next) {
      const { page } = queue.state;
      const rows = queueRows(page);
      const id = rows[from].entryId;
      const player = props.target.state.selectedId;
      try {
        const result = await (to === undefined
          ? queue.remove(id)
          : queue.move(id, rows[to].position, next));
        if (result === 'applied') {
          return true;
        }
      } catch (error) {
        reportError(error);
        return false;
      }
      if (props.target.state.selectedId !== player) return false;
      if (queueWentOn(page, queue.state.page)) return;
      refuse(true);
      return false;
    },
    // Without a page, another player was chosen.
    changed: () => refuse(!!queue.state.page),
    idle() {
      const done = focus;
      requestAnimationFrame(() => done?.cancel());
    },
  });
  function keepFocus() {
    const active = document.activeElement;
    const lost = focus?.destination(
      active === document.body ? null : active,
      (id) => grips.get(id),
      heading,
    );
    if (lost instanceof HTMLElement) lost.focus({ preventScroll: true });
  }
  // Another control takes the focus for good, even if it gives it up again.
  document.addEventListener('focusin', keepFocus);
  onCleanup(() => document.removeEventListener('focusin', keepFocus));
  createEffect(() => [rows(), settled()], () => {
    keepFocus();
    if (!queue.state.page) refuse(false);
    void edits.resume();
  });

  function registerGrip(id: string, grip: HTMLButtonElement): () => void {
    grips.set(id, grip);
    return function unregisterGrip(): void {
      if (grips.get(id) === grip) grips.delete(id);
    };
  }

  function moveByKeyboard(row: number, by: number, grip: HTMLButtonElement) {
    refuse(false);
    const id = edits.at(row).id;
    focus = queueFocusIntent<Element>(id, grip, document.activeElement);
    edits.step(row, by);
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
      <Show when={queue.state.conflicted || refused()}>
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
                        edits={edits}
                        refuse={refuse}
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
