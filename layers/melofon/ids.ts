/** Decode the native wire form of an ID that core stores as a number. */
export function decodeNumericId(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return;
  const id = Number(value);
  if (Number.isSafeInteger(id)) return id;
}

export function nullableWireId(id: number | null): string | null {
  return id === null ? null : String(id);
}
