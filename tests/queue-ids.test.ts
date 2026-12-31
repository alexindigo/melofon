import { assert, assertEquals, assertRejects } from '@std/assert';
import { createQueueIds } from '../src/queue-ids.ts';

/** The household's counter. While `hold` is on, reservations wait for `free`. */
function counter(next = 1) {
  const reserved: number[] = [];
  let gate: PromiseWithResolvers<void> | undefined;
  let fails = false;
  return {
    reserved,
    hold: () => void (gate = Promise.withResolvers()),
    free: () => gate?.resolve(),
    fail: (value: boolean) => void (fails = value),
    /** Somebody else takes some, too. */
    skip: (count: number) => void (next += count),
    async reserve(count: number) {
      reserved.push(count);
      await gate?.promise;
      if (fails) throw new Error('disk');
      const first = next;
      next += count;
      return first;
    },
  };
}
const settled = () => new Promise((done) => setTimeout(done, 0));

Deno.test('queue IDs: a block is reserved once, and half of it calls for the next in the background', async () => {
  const c = counter(81);
  const ids = createQueueIds(c.reserve, { size: 10 });
  await ids.fill();
  c.hold();
  assertEquals([await ids.take(2), await ids.take(3)], [81, 83]);
  assertEquals(c.reserved, [10]);
  // Six are used: the next block is on its way, and nobody waits for it.
  assertEquals(await ids.take(1), 86);
  assertEquals(c.reserved, [10, 10]);
  assertEquals(await ids.take(4), 87);
  let given: number | undefined;
  const waiting = ids.take(1).then((first) => given = first);
  await settled();
  assertEquals(given, undefined, 'an empty block waits');
  assertEquals(c.reserved, [10, 10], 'for the one on its way');
  c.free();
  assertEquals(await waiting, 91);
});

Deno.test('queue IDs: those of one addition are consecutive, whatever its size', async () => {
  const c = counter();
  const ids = createQueueIds(c.reserve, { size: 10 });
  await ids.fill();
  assertEquals(await ids.take(4), 1);
  assertEquals(await ids.take(25), 5);
  // Somebody else took numbers in between: the rest of the block is lost.
  c.skip(100);
  const [a, b] = await Promise.all([ids.take(8), ids.take(8)]);
  assert(a > 30);
  assertEquals(Math.abs(a - b) >= 8, true);
});

Deno.test('queue IDs: every number is given once and in ascending order, also to many at once', async () => {
  const c = counter();
  const ids = createQueueIds(c.reserve, { size: 7 });
  const given: number[] = [];
  await Promise.all(Array.from({ length: 200 }, async (_, i) => {
    const count = i % 9 + 1;
    const first = await ids.take(count);
    for (let k = 0; k < count; k++) given.push(first + k);
    if (i % 5 === 0) c.skip(i % 3);
  }));
  assertEquals(new Set(given).size, given.length);
  assertEquals(given, given.toSorted((a, b) => a - b));
});

Deno.test('queue IDs: a failed reservation fails whoever needs it, and the next one tries again', async () => {
  const c = counter();
  const failed: unknown[] = [];
  const ids = createQueueIds(c.reserve, {
    size: 4,
    onFailure: (error) => failed.push(error),
  });
  await ids.fill();
  c.fail(true);
  assertEquals(await ids.take(3), 1, 'the background is not its business');
  await settled();
  assertEquals(failed.length, 1);
  await assertRejects(() => ids.take(2), Error, 'disk');
  c.fail(false);
  assertEquals(await ids.take(2), 4);
  for (const count of [0, -1, 1.5]) {
    await assertRejects(() => ids.take(count), Error, 'Invalid queue id count');
  }
});
