import { createSignal, onCleanup } from 'solid-js';
import { rangeKey, rangeValue } from './range-values.ts';

export interface RangeLaneProps {
  label: string;
  value: number;
  max: number;
  step: number;
  disabled?: boolean;
  valueText?(value: number): string;
  onBegin?(): void;
  onPreview?(value: number): void;
  onCommit?(value: number): void;
  commitUnchanged?(value: number): boolean;
  onEnd?(): void;
}

export function RangeLane(props: RangeLaneProps) {
  let rail!: HTMLDivElement;
  let pointer: number | undefined;
  const [preview, setPreview] = createSignal<number>();
  const value = () => preview() ?? props.value;
  const readonly = () => props.disabled || !props.onPreview && !props.onCommit;
  function pick(event: PointerEvent): number {
    const bounds = rail.getBoundingClientRect();
    return rangeValue((event.clientX - bounds.left) / bounds.width, props.max);
  }
  function previewAt(event: PointerEvent): void {
    if (pointer !== event.pointerId || readonly()) return;
    const next = pick(event);
    setPreview(next);
    props.onPreview?.(next);
  }
  function begin(
    event: PointerEvent & { currentTarget: HTMLDivElement },
  ): void {
    if (readonly() || pointer !== undefined || event.button !== 0) return;
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    pointer = event.pointerId;
    props.onBegin?.();
    previewAt(event);
  }
  function finish(event?: PointerEvent): void {
    if (pointer === undefined || event && pointer !== event.pointerId) return;
    if (event?.type === 'pointerup' && !readonly()) {
      const next = pick(event);
      if (next !== preview()) props.onPreview?.(next);
      props.onCommit?.(next);
    }
    pointer = undefined;
    setPreview(undefined);
    props.onEnd?.();
  }
  function keyDown(event: KeyboardEvent): void {
    if (readonly() || pointer !== undefined) return;
    const next = rangeKey(event.key, value(), props.max, props.step);
    if (next === undefined) return;
    event.preventDefault();
    if (next !== value()) (props.onCommit ?? props.onPreview)?.(next);
    else if (props.commitUnchanged?.(next)) props.onCommit?.(next);
  }
  onCleanup(() => finish());

  return (
    <div
      class={['range-control', { 'is-readonly': readonly() }]}
      role={readonly() ? 'progressbar' : 'slider'}
      tabindex={readonly() ? undefined : 0}
      aria-label={props.label}
      aria-valuemin={0}
      aria-valuemax={props.max}
      aria-valuenow={value()}
      aria-valuetext={props.valueText?.(value())}
      onPointerDown={begin}
      onPointerMove={previewAt}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onKeyDown={keyDown}
    >
      <div class='range-rail' ref={rail}>
        <div class='range-lane'>
          <div class='range-track' />
          <div
            class='range-fill'
            style={{ 'inline-size': `${100 * value() / props.max}%` }}
          />
          <div class='range-thumb-slot'>
            <div class='range-thumb' />
          </div>
        </div>
      </div>
    </div>
  );
}
