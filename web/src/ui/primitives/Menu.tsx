import { createSignal, createUniqueId, onCleanup } from 'solid-js';
import { IconButton } from './Button.tsx';
import type { IconName } from './Icon.tsx';
import { useOverlays } from './Surface.tsx';

export function Menu(
  props: {
    label: string;
    title: string;
    icon: IconName;
    children: (close: () => void) => import('@solidjs/web').JSX.Element;
  },
) {
  const id = createUniqueId();
  const overlays = useOverlays();
  const [open, setOpen] = createSignal(false);
  let panel!: HTMLDivElement;
  function close(): void {
    overlays.close(panel);
  }
  function syncOpen(): void {
    const visible = panel.matches(':popover-open');
    setOpen(visible);
    if (!visible) overlays.didClose(panel);
  }
  function toggle(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ): void {
    overlays.toggle(panel, 'popover', event.currentTarget);
  }
  onCleanup(close);

  return (
    <>
      <IconButton
        icon={props.icon}
        label={props.label}
        aria-controls={id}
        aria-expanded={open() ? 'true' : 'false'}
        onClick={toggle}
      />
      <div
        ref={panel}
        class='surface surface-popover'
        popover='auto'
        id={id}
        onToggle={syncOpen}
        role='region'
        aria-labelledby={`${id}-title`}
      >
        <h2 class='surface-title' id={`${id}-title`}>{props.title}</h2>
        <div class='surface-body'>{props.children(close)}</div>
      </div>
    </>
  );
}
