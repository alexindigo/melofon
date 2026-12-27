import { assertEquals } from '@std/assert';
import { createBodyIdle } from '../src/body-idle.ts';
import { createLookupNetwork } from '../src/lookups/net.ts';
import type { State } from '../src/state.ts';
import { idleClock } from './helpers/idle-clock.ts';

Deno.test('transfers and downloads share one idle setting, read for each transfer', async () => {
  const declared: [string, unknown][] = [];
  const stored: { seconds?: number } = {};
  const state = {
    declare(key: string, schema: unknown) {
      if (/idle/i.test(key)) declared.push([key, schema]);
    },
    getTyped: () => Promise.resolve(stored.seconds),
  } as unknown as Pick<State, 'declare' | 'getTyped'>;
  const clock = idleClock();
  const idle = createBodyIdle(state, clock.deadline);
  createLookupNetwork({ state });
  const shared = declared.filter(([key]) => key === 'lookups.bodyIdleSeconds');
  assertEquals(shared.length, 2);
  assertEquals(shared[0], shared[1]);

  assertEquals(await idle.ms(), 10000);
  assertEquals(await createBodyIdle().ms(), 10000);
  const first = await idle.limit();
  stored.seconds = 30;
  const second = await idle.limit();
  first(() => {});
  second(() => {});
  assertEquals(clock.lengths, [10000, 30000]);
});
