export interface WindowRange {
  start: number;
  end: number;
  before: number;
  after: number;
}

/** Scroll positions may be quantized even when a row CSS height is fractional. */
export function firstVisibleRow(top: number, rowHeight: number): number {
  const row = Math.floor(top / rowHeight);
  return top >= Math.round((row + 1) * rowHeight) ? row + 1 : row;
}

/** Fixed-height rows; a grid groups its items into rows before windowing. */
export function createWindow(options: {
  count: number;
  rowHeight: number;
  overscan: number;
}) {
  const { count, rowHeight, overscan } = options;
  if (
    !Number.isSafeInteger(count) || count < 0 ||
    !Number.isFinite(rowHeight) || rowHeight <= 0 ||
    !Number.isSafeInteger(overscan) || overscan < 0
  ) throw new RangeError('Invalid virtual window dimensions');
  const height = count * rowHeight;

  function range(scrollTop: number, viewportHeight: number): WindowRange {
    const top = Math.min(height, Math.max(0, scrollTop));
    const first = Math.min(count, Math.floor(top / rowHeight));
    if (viewportHeight <= 0 || top >= height) {
      return {
        start: first,
        end: first,
        before: first * rowHeight,
        after: (count - first) * rowHeight,
      };
    }
    const start = Math.max(0, first - overscan);
    const end = Math.min(
      count,
      Math.ceil((top + viewportHeight) / rowHeight) + overscan,
    );
    return {
      start,
      end,
      before: start * rowHeight,
      after: (count - end) * rowHeight,
    };
  }

  return { range, height };
}
