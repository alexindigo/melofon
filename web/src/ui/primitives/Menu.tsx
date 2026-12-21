import { createSignal, createUniqueId, onCleanup } from 'solid-js';
import { IconButton } from './Button.tsx';
import type { IconName } from './Icon.tsx';
import type { JSX } from '@solidjs/web';
import { useOverlays } from './Surface.tsx';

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
    if (event.newState === 'closed') props.onClose?.();
  }
  function toggle(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ): void {
    overlays.toggle(panel, 'popover', event.currentTarget);
  }
  onCleanup(close);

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
        role='region'
        aria-labelledby={`${id}-title`}
      >
        <h2 class='surface-title' id={`${id}-title`}>{props.title}</h2>
        <div class='surface-body'>{props.children(close, () => trigger)}</div>
      </div>
    </>
  );
}
