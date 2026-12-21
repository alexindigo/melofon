export function timelineMode(live: boolean, duration: number) {
  if (live) return 'live';
  return duration > 0 ? 'range' : 'elapsed';
}
