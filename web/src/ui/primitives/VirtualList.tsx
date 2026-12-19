import type { JSX } from '@solidjs/web';
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
} from 'solid-js';
import { createWindow } from '../../client/window.ts';
import { windowRows } from './window-rows.ts';

/** Rows fill one scrollport. For grids, pass one group of cards per row. */
export function VirtualList<T>(props: {
  rows: readonly T[];
  rowHeight: number;
  overscan?: number;
  label: string;
  class?: string;
  header?: JSX.Element;
  footer?: JSX.Element;
  row(item: T, index: () => number): JSX.Element;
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
    measure();
    onCleanup(() => observer.disconnect());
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
  const rows = createMemo(() => indices().map((index) => props.rows[index]!));

  function loseRowFocus(
    event: FocusEvent & { currentTarget: HTMLDivElement },
  ): void {
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) return;
    setFocused(undefined);
  }

  return (
    <div class={['virtual-list', props.class]}>
      {props.header}
      <div
        ref={setPort}
        class='virtual-scrollport'
        role='region'
        aria-label={props.label}
        tabindex={0}
        onScroll={(event) => setTop(event.currentTarget.scrollTop)}
      >
        <For each={rows()}>
          {(row, position) => {
            const index = () => indices()[position()]!;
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
