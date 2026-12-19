/** Keep the focused row mounted while representing every other offscreen row by a spacer. */
export function windowRows(
  start: number,
  end: number,
  count: number,
  focused?: number,
): number[] {
  const visible = Array.from({ length: end - start }, (_, i) => start + i);
  if (focused === undefined || focused < 0 || focused >= count) return visible;
  if (focused < start) visible.unshift(focused);
  else if (focused >= end) visible.push(focused);
  return visible;
}
