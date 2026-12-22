import type { JSX } from '@solidjs/web';
import { createEffect, createUniqueId, onCleanup } from 'solid-js';
import { IconButton } from './Button.tsx';
import { useOverlays } from './Surface.tsx';

export function Dialog(props: {
  title: string;
  trigger?(open: (opener: HTMLElement) => void): JSX.Element;
  opener?: HTMLElement | null;
  panelClass?: string;
  beforeClose?(): boolean;
  onDismiss?(): void;
  banner?(focusHeading: () => void): JSX.Element;
  children(close: () => void): JSX.Element;
}) {
  const overlays = useOverlays();
  const titleId = createUniqueId();
  let dialog!: HTMLDialogElement;
  let heading!: HTMLHeadingElement;
  function open(opener?: HTMLElement | null): void {
    overlays.toggle(dialog, 'dialog', opener);
  }
  function close(): void {
    if (props.beforeClose?.() !== false) overlays.close(dialog);
  }
  function backDrop(event: MouseEvent): void {
    if (event.target === dialog) close();
  }
  function focusHeading(): void {
    if (dialog.open) heading.focus({ preventScroll: true });
  }
  function didClose(): void {
    if (!overlays.didClose(dialog)) return;
    if (document.activeElement === document.body && props.opener?.isConnected) {
      props.opener.focus({ preventScroll: true });
    }
    props.onDismiss?.();
  }
  createEffect(() => true, () => {
    if (!props.trigger) open(props.opener);
  });
  createEffect(() => props.title, () => {
    if (!props.trigger) focusHeading();
  });
  onCleanup(() => overlays.close(dialog));

  return (
    <>
      {props.trigger?.(open)}
      <dialog
        ref={dialog}
        class={['surface surface-dialog', props.panelClass]}
        aria-labelledby={titleId}
        onClick={backDrop}
        onCancel={(event) => {
          event.preventDefault();
          close();
        }}
        onClose={didClose}
      >
        <header class='surface-heading'>
          <h2
            ref={heading}
            class='surface-title'
            id={titleId}
            tabindex={props.trigger ? undefined : -1}
            autofocus={!props.trigger}
          >
            {props.title}
          </h2>
          <IconButton icon='close' label='Close dialog' onClick={close} />
        </header>
        {props.banner?.(focusHeading)}
        <div class='surface-body'>{props.children(close)}</div>
      </dialog>
    </>
  );
}
