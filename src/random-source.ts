/** Integer-only randomness port. The exclusive bound may be as large as 2^32. */
export interface RandomSource {
  int(bound: number): number;
}

/** Rejection sampling avoids modulo bias, including for non-power-of-two bounds. */
export function createRandomSource(
  draw: () => number = randomUint32,
): RandomSource {
  return {
    int: function uniformInt(bound) {
      if (!Number.isSafeInteger(bound) || bound < 1 || bound > 0x100000000) {
        throw new RangeError('Random bound must be an integer in [1, 2^32]');
      }
      const limit = 0x100000000 - 0x100000000 % bound;
      let value: number;
      do value = draw(); while (value >= limit);
      return value % bound;
    },
  };
}

function randomUint32(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}
