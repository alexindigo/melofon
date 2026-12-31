import { assertEquals } from '@std/assert';
import { createTurns } from '../src/turns.ts';

Deno.test('turns: others are let in after so many items, and not in between', async () => {
  const seen: string[] = [];
  const turn = createTurns(2);
  const others = setInterval(() => seen.push('others'), 0);
  try {
    for (const item of ['a', 'b', 'c', 'd', 'e']) {
      seen.push(item);
      await turn();
    }
  } finally {
    clearInterval(others);
  }
  assertEquals(
    seen.filter((name, i) => name !== seen[i - 1]),
    ['a', 'b', 'others', 'c', 'd', 'others', 'e'],
  );
});
