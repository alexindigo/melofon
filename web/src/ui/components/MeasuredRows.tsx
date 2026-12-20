import type { JSX } from '@solidjs/web';
import { createEffect, createSignal, Show } from 'solid-js';

/** Translate CSS layout into window model inputs, without a second set of breakpoints. */
export function MeasuredRows(props: {
  class: string;
  probe?: JSX.Element;
  children(measurement: () => { height: number; columns: number }): JSX.Element;
}) {
  const [probe, setProbe] = createSignal<HTMLDivElement>();
  const [size, setSize] = createSignal<{ height: number; columns: number }>();
  createEffect(probe, (node) => {
    if (!node) return;
    function measure() {
      if (!node) return;
      const height = node.getBoundingClientRect().height;
      const columns =
        Number(getComputedStyle(node).getPropertyValue('--card-columns')) || 1;
      setSize((last) =>
        !height || (last?.height === height && last.columns === columns)
          ? last
          : { height, columns }
      );
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  });
  return (
    <div class='measured-rows'>
      <div class='row-probe' aria-hidden='true'>
        <div class={props.class} ref={setProbe}>{props.probe}</div>
      </div>
      <Show when={size()}>{props.children}</Show>
    </div>
  );
}
