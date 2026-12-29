/** A keyboard move owns focus until the user focuses another control. Rows can
 * be drawn several times until it is done. */
export function queueFocusIntent<T>(id: string, origin: T, active: T | null) {
  let pending = active === origin;

  function cancel(): void {
    pending = false;
  }

  function destination(
    active: T | null,
    findGrip: (entryId: string) => T | undefined,
    fallback: T,
  ): T | undefined {
    if (active !== null && active !== findGrip(id)) cancel();
    return pending && active === null ? findGrip(id) ?? fallback : undefined;
  }

  return { cancel, destination };
}
