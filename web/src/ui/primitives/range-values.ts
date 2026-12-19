export function rangeValue(fraction: number, max: number): number {
  return Math.round(Math.min(1, Math.max(0, fraction)) * max);
}

export function rangeKey(
  key: string,
  current: number,
  max: number,
  step: number,
): number | undefined {
  switch (key) {
    case 'Home':
      return 0;
    case 'End':
      return max;
    case 'ArrowLeft':
    case 'ArrowDown':
      return Math.max(0, current - step);
    case 'ArrowRight':
    case 'ArrowUp':
      return Math.min(max, current + step);
  }
}
