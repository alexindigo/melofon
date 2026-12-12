export function instantMs(iso: string): number;
export function instantMs(iso: string | null): number | null;
export function instantMs(iso: string | null) {
  return iso === null ? null : Date.parse(iso);
}
