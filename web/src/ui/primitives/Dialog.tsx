import type { JSX } from '@solidjs/web';
import { createUniqueId, onCleanup } from 'solid-js';
import { IconButton } from './Button.tsx';
import { useOverlays } from './Surface.tsx';

export function Dialog(props: {
  title: string;
  trigger(open: (opener: HTMLElement) => void): JSX.Element;
  children(close: () => void): JSX.Element;
}) {
  const overlays = useOverlays();
  const titleId = createUniqueId();
  let dialog!: HTMLDialogElement;
  function open(opener: HTMLElement): void {
    overlays.toggle(dialog, 'dialog', opener);
  }
  function close(): void {
    overlays.close(dialog);
  }
  function backDrop(event: MouseEvent): void {
    if (event.target === dialog) close();
  }
  onCleanup(close);

  return (
    <>
      {props.trigger(open)}
      <dialog
        ref={dialog}
        class='surface surface-dialog'
        aria-labelledby={titleId}
        onClick={backDrop}
        onClose={() => overlays.didClose(dialog)}
      >
        <header class='surface-heading'>
          <h2 class='surface-title' id={titleId}>{props.title}</h2>
          <IconButton icon='close' label='Close dialog' onClick={close} />
        </header>
        <div class='surface-body'>{props.children(close)}</div>
      </dialog>
    </>
  );
}
