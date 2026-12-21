import {
  createContext,
  onCleanup,
  type ParentProps,
  useContext,
} from 'solid-js';

type TopLayer = 'dialog' | 'popover';

function createOverlays() {
  let active: { element: HTMLElement; mode: TopLayer } | undefined;

  function close(element = active?.element): void {
    if (!element || element !== active?.element) return;
    const { mode } = active;
    active = undefined;
    if (mode === 'dialog') (element as HTMLDialogElement).close();
    else if (element.matches(':popover-open')) element.hidePopover();
  }

  function toggle(
    element: HTMLElement,
    mode: TopLayer,
    opener?: HTMLElement | null,
  ): void {
    if (active?.element === element && isOpen(element)) {
      close(element);
      return;
    }
    close();
    active = { element, mode };
    if (mode === 'dialog') (element as HTMLDialogElement).showModal();
    else element.showPopover({ source: opener ?? undefined });
  }

  function didClose(element: HTMLElement): boolean {
    // Native close/toggle events are queued; the same surface may have opened
    // again before its previous event reaches us.
    if (isOpen(element)) return false;
    if (active?.element === element) active = undefined;
    return true;
  }

  function isOpen(element = active?.element): boolean {
    return !!element?.matches('dialog[open], :popover-open');
  }

  return { close, didClose, isOpen, toggle };
}

const Overlays = createContext<ReturnType<typeof createOverlays>>();

export function OverlayScope(props: ParentProps) {
  const overlays = createOverlays();
  onCleanup(() => overlays.close());
  return <Overlays value={overlays}>{props.children}</Overlays>;
}

export function useOverlays() {
  const owner = useContext(Overlays);
  if (!owner) throw new Error('Missing overlay scope');
  return owner;
}
