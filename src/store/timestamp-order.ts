/** Private SQL timestamp order, without rounding BIGINT microseconds to Number. */
export function compareEpochMicros(a: string, b: string): number {
  const left = BigInt(a), right = BigInt(b);
  return left < right ? -1 : left > right ? 1 : 0;
}
