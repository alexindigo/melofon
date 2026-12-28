/** Retain an interactive surface's footprint through the native click, not just
 * pointerup: a reflow between pointerup and click can still steal the target. */
export function createPressLayout(ports: {
  hold(): () => void;
  afterPointerUp(callback: () => void): () => void;
}) {
  let active: {
    id: number;
    restore(): void;
    cancelFallback?: () => void;
  } | undefined;
  function cancel(id?: number): void {
    if (!active || id !== undefined && active.id !== id) return;
    const previous = active;
    active = undefined;
    previous.cancelFallback?.();
    previous.restore();
  }
  function begin(id: number): boolean {
    if (active) return false;
    active = { id, restore: ports.hold() };
    return true;
  }
  function pointerUp(id: number): void {
    if (!active || active.id !== id) return;
    const current = active;
    current.cancelFallback ??= ports.afterPointerUp(function withoutClick() {
      if (active === current) cancel();
    });
  }
  function click(): void {
    cancel();
  }
  return { begin, pointerUp, click, cancel };
}
