import type { JSX } from '@solidjs/web';
import { createEffect, createMemo, createSignal, For } from 'solid-js';
import { createWindow, firstVisibleRow } from '../../client/window.ts';
import { windowRows } from './window-rows.ts';

/** Rows fill one scrollport. For grids, pass one group of cards per row. */
export function VirtualList<T>(props: {
  rows: readonly T[];
  /** What a row is, so that it stays the same one when the data refreshes. */
  rowKey(row: T, index: number): unknown;
  rowHeight: number;
  overscan?: number;
  label: string;
  class?: string;
  header?: JSX.Element;
  footer?: JSX.Element;
  scroll?: { initialRow(): number; connect(readRow: () => number): () => void };
  rowCount?: number;
  row(item: () => T, index: () => number): JSX.Element;
}) {
  const [top, setTop] = createSignal(0);
  const [height, setHeight] = createSignal(0);
  const [port, setPort] = createSignal<HTMLDivElement>();
  const [focused, setFocused] = createSignal<number>();
  createEffect(port, (element) => {
    if (!element) return;
    function measure() {
      if (element) {
        setHeight(element.clientHeight);
        setTop(element.scrollTop);
      }
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (props.scroll) {
      element.scrollTop = props.scroll.initialRow() * props.rowHeight;
    }
    measure();
    const detach = props.scroll?.connect(() =>
      firstVisibleRow(element.scrollTop, props.rowHeight)
    );
    return () => {
      observer.disconnect();
      detach?.();
    };
  });
  const range = createMemo(() =>
    createWindow({
      count: props.rows.length,
      rowHeight: props.rowHeight,
      overscan: props.overscan ?? 4,
    }).range(top(), height())
  );
  const indices = createMemo(() => {
    const { start, end } = range();
    return windowRows(start, end, props.rows.length, focused());
  });
  const rows = createMemo(() =>
    indices().map((index) => ({ index, row: props.rows[index]! }))
  );

  function loseRowFocus(
    event: FocusEvent & { currentTarget: HTMLDivElement },
  ): void {
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) return;
    setFocused(undefined);
  }

  function scroll(event: Event & { currentTarget: HTMLDivElement }): void {
    setTop(event.currentTarget.scrollTop);
  }

  return (
    <div
      class={['virtual-list', props.class]}
      role={props.rowCount === undefined ? undefined : 'table'}
      aria-rowcount={props.rowCount}
    >
      {props.header}
      <div
        ref={setPort}
        class='virtual-scrollport'
        role={props.rowCount === undefined ? 'region' : 'rowgroup'}
        aria-label={props.label}
        tabindex={0}
        onScroll={scroll}
      >
        <For each={rows()} keyed={({ row, index }) => props.rowKey(row, index)}>
          {(entry, position) => {
            const index = () => entry().index;
            const row = createMemo(() => entry().row);
            const space = () =>
              (index() - (indices()[position() - 1] ?? -1) - 1) *
              props.rowHeight;
            return (
              <>
                <div
                  aria-hidden='true'
                  style={{ 'block-size': `${space()}px` }}
                />
                <div
                  class='virtual-row'
                  role={props.rowCount === undefined
                    ? undefined
                    : 'presentation'}
                  style={{ 'block-size': `${props.rowHeight}px` }}
                  onFocusIn={() => setFocused(index())}
                  onFocusOut={loseRowFocus}
                >
                  {props.row(row, index)}
                </div>
              </>
            );
          }}
        </For>
        <div
          aria-hidden='true'
          style={{
            'block-size': `${
              (props.rows.length - (indices().at(-1) ?? -1) - 1) *
              props.rowHeight
            }px`,
          }}
        />
        {props.footer}
      </div>
    </div>
  );
}
