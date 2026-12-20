type FocusStop = { focus(): void };

/** Let the browser handle interior Tab stops; wrap at either boundary. */
export function wrapBoundaryTab(
  event: {
    key: string;
    shiftKey: boolean;
    defaultPrevented: boolean;
    preventDefault(): void;
  },
  active: unknown,
  first: FocusStop | null | undefined,
  last: FocusStop | null | undefined,
): void {
  if (event.key !== 'Tab' || event.defaultPrevented || !first || !last) return;
  const from = event.shiftKey ? first : last;
  if (active !== from) return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
}
