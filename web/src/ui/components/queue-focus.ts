/** A keyboard move owns focus until the user focuses another control. */
export function queueFocusIntent<T>(id: string, origin: T, active: T | null) {
  let pending = active === origin;

  function focusChanged(target: T | null): void {
    if (target !== null && target !== origin) cancel();
  }

  function cancel(): void {
    pending = false;
  }

  function destination(
    active: T | null,
    findGrip: (entryId: string) => T | undefined,
    fallback: T,
  ): T | undefined {
    const restore = pending && active === null;
    cancel();
    return restore ? findGrip(id) ?? fallback : undefined;
  }

  return { focusChanged, cancel, destination };
}
