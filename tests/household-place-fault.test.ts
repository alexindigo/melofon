import { assertEquals } from '@std/assert';
import { claimPlaceFault, pauseFaultMatches } from './household/place-fault.ts';

const fault = {
  mode: 'drop',
  user: 'admin',
  episode: 'e',
  player: '1',
  key: 'k',
  other: 'friend',
};
const player = { id: '1', episode: 'e', state: 'paused', positionMs: 8000 };
Deno.test('place fault: only the target paused position can consume a pause fault', () => {
  assertEquals(pauseFaultMatches(fault, 'admin', 'e', 8000, player), true);
  for (
    const candidate of [
      { ...player, state: 'playing' },
      { ...player, id: '2' },
      { ...player, episode: 'other' },
      { ...player, positionMs: 9000 },
      null,
    ]
  ) {
    assertEquals(
      pauseFaultMatches(fault, 'admin', 'e', 8000, candidate),
      false,
    );
  }
  assertEquals(pauseFaultMatches(fault, 'friend', 'e', 8000, player), false);
  assertEquals(pauseFaultMatches(fault, 'admin', 'other', 8000, player), false);
});
Deno.test('place fault: routine saves do not claim', async () => {
  let removed = false;
  assertEquals(
    await claimPlaceFault('f', () => false, {
      read: () => Promise.resolve(JSON.stringify(fault)),
      remove: () => {
        removed = true;
        return Promise.resolve();
      },
    }),
    undefined,
  );
  assertEquals(removed, false);
});
Deno.test('place fault: only one concurrent remover claims', async () => {
  let present = true;
  const io = {
    read: () => Promise.resolve(JSON.stringify(fault)),
    remove: () => {
      if (!present) return Promise.reject(new Deno.errors.NotFound('claimed'));
      present = false;
      return Promise.resolve();
    },
  };
  const result = await Promise.allSettled([
    claimPlaceFault('f', () => true, io),
    claimPlaceFault('f', () => true, io),
  ]);
  assertEquals(result.filter((r) => r.status === 'fulfilled').length, 2);
  assertEquals(
    result.filter((r) => r.status === 'fulfilled' && r.value).length,
    1,
  );
});
