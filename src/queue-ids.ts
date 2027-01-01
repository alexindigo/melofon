/** Enough for many additions, so that hardly one of them waits for the disk. */
const BLOCK = 10_000;

/** Numbers for queue entries, reserved ahead in blocks. Whoever adds something
 * takes them from memory. What is left of a block at the end of the process is
 * lost: gaps are allowed, a number which was given twice is not.
 * There is only one range and it only moves up, as every player needs it. */
export function createQueueIds(
  /** Reserves this many for the household and tells the first one. */
  reserve: (count: number) => Promise<number>,
  { size = BLOCK, onFailure = () => {} }: {
    size?: number;
    onFailure?: (error: unknown) => void;
  } = {},
) {
  let next = 0;
  let end = 0;
  let filling: Promise<void> | undefined;
  /** At most one at a time. Whoever comes later joins it. */
  function fill(atLeast = 0): Promise<void> {
    if (filling) return filling;
    const count = Math.max(size, atLeast);
    const filled = reserve(count).then((first) => {
      // Somebody else took numbers in between: the rest stays a gap.
      if (first !== end) next = first;
      end = first + count;
    }).finally(() => filling = undefined);
    return filling = filled;
  }
  return {
    /** The first block. Nobody has to wait for it. */
    fill: () => fill().catch(onFailure),
    /** The first of this many consecutive numbers. */
    async take(count: number): Promise<number> {
      if (!Number.isSafeInteger(count) || count < 1) {
        throw new Error('Invalid queue id count');
      }
      while (end - next < count) await fill(count);
      const first = next;
      next += count;
      if (end - next < size / 2) void fill().catch(onFailure);
      return first;
    },
  };
}
