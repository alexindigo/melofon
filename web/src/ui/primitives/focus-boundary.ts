type FocusStop = { focus(): void };

type TabCandidate = FocusStop & {
  tabIndex: number;
  matches(selectors: string): boolean;
  closest(selectors: string): unknown;
  checkVisibility(options: { visibilityProperty: boolean }): boolean;
};

/** Find the endpoints without assuming which controls are currently rendered. */
export function boundaryStops<T extends TabCandidate>(
  candidates: Iterable<T>,
): [first: T | undefined, last: T | undefined] {
  const stops = Array.from(candidates).filter(function canTab(element) {
    return element.tabIndex >= 0 && !element.matches(':disabled') &&
      !element.closest('[inert]') &&
      element.checkVisibility({ visibilityProperty: true });
  });
  return [stops[0], stops.at(-1)];
}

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
