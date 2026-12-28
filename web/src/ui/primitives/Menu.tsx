import { createSignal, createUniqueId, onCleanup } from 'solid-js';
import { IconButton } from './Button.tsx';
import type { IconName } from './Icon.tsx';
import type { JSX } from '@solidjs/web';
import { useOverlays } from './Surface.tsx';
import { createPressLayout } from './press-layout.ts';

export function Menu(
  props: {
    label: string;
    description?: string;
    title: string;
    icon?: IconName;
    triggerClass?: string;
    trigger?: JSX.Element;
    panelClass?: string;
    onOpenChange?(open: boolean): void;
    onClose?(): void;
    children: (
      close: () => void,
      opener: () => HTMLButtonElement,
    ) => JSX.Element;
  },
) {
  const id = createUniqueId();
  const overlays = useOverlays();
  const [open, setOpen] = createSignal(false);
  let panel!: HTMLDivElement;
  let trigger!: HTMLButtonElement;
  const press = createPressLayout({
    hold: holdSize,
    afterPointerUp(callback) {
      const timer = setTimeout(callback, 0);
      return () => clearTimeout(timer);
    },
  });
  function holdSize(): () => void {
    const box = panel.getBoundingClientRect();
    const { blockSize, inlineSize, overflowX, overflowY } = panel.style;
    const horizontal = panel.scrollWidth > panel.clientWidth;
    const vertical = panel.scrollHeight > panel.clientHeight;
    panel.style.blockSize = `${box.height}px`;
    panel.style.inlineSize = `${box.width}px`;
    // Keep existing scrollbar gutters too: a newly appearing scrollbar can
    // wrap a heading above the pressed row even when the outer box is fixed.
    panel.style.overflowX = horizontal ? 'scroll' : 'hidden';
    panel.style.overflowY = vertical ? 'scroll' : 'hidden';
    addEventListener('pointerup', pointerUp, true);
    addEventListener('pointercancel', pointerCancel, true);
    addEventListener('click', finishClick);
    addEventListener('blur', cancelPress);
    return function restoreSize() {
      panel.style.blockSize = blockSize;
      panel.style.inlineSize = inlineSize;
      panel.style.overflowX = overflowX;
      panel.style.overflowY = overflowY;
      removeEventListener('pointerup', pointerUp, true);
      removeEventListener('pointercancel', pointerCancel, true);
      removeEventListener('click', finishClick);
      removeEventListener('blur', cancelPress);
    };
  }
  function pointerDown(event: PointerEvent): void {
    if (event.isPrimary && event.button === 0) press.begin(event.pointerId);
  }
  function pointerUp(event: PointerEvent): void {
    press.pointerUp(event.pointerId);
  }
  function pointerCancel(event: PointerEvent): void {
    press.cancel(event.pointerId);
  }
  function finishClick(): void {
    press.click();
  }
  function cancelPress(): void {
    press.cancel();
  }
  function close(): void {
    overlays.close(panel);
  }
  function syncOpen(): void {
    const visible = panel.matches(':popover-open');
    setOpen(visible);
    props.onOpenChange?.(visible);
    if (!visible) overlays.didClose(panel);
  }
  function beforeToggle(event: ToggleEvent): void {
    // Native toggle events may coalesce a close and immediate reopen.
    if (event.newState === 'closed') {
      press.cancel();
      props.onClose?.();
    }
  }
  function toggle(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ): void {
    overlays.toggle(panel, 'popover', event.currentTarget);
  }
  onCleanup(() => {
    press.cancel();
    close();
  });

  return (
    <>
      {props.icon
        ? (
          <IconButton
            ref={(element) => trigger = element}
            icon={props.icon}
            label={props.label}
            aria-controls={id}
            aria-expanded={open() ? 'true' : 'false'}
            onClick={toggle}
          />
        )
        : (
          <button
            ref={trigger}
            type='button'
            class={props.triggerClass}
            aria-label={props.label}
            aria-description={props.description}
            aria-controls={id}
            aria-expanded={open() ? 'true' : 'false'}
            onClick={toggle}
          >
            {props.trigger}
          </button>
        )}
      <div
        ref={panel}
        class={['surface surface-popover', props.panelClass]}
        popover='auto'
        id={id}
        onBeforeToggle={beforeToggle}
        onToggle={syncOpen}
        onPointerDown={pointerDown}
        role='region'
        aria-labelledby={`${id}-title`}
      >
        <h2 class='surface-title' id={`${id}-title`}>{props.title}</h2>
        <div class='surface-body'>{props.children(close, () => trigger)}</div>
      </div>
    </>
  );
}
