// Sends every `read` past the slot, as while a write is stuck in it. For one
// store: `forceViews(store)`. For whole test files:
//   deno test -A --preload=tests/helpers/forced-views-everywhere.ts <files>
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Engine } from '../../src/store/engine.ts';

export interface ForcedReads {
  asked: number;
  /** Had to take the slot after all. The first one opens the view. */
  inSlot: number;
}

export function forceViews(engine: Engine): ForcedReads {
  const counted: ForcedReads = { asked: 0, inSlot: 0 };
  const forced = new AsyncLocalStorage<boolean>();
  const { read, exclusive } = engine;
  engine.exclusive = (fn) => {
    // A reader's own function never gets here: nested operations are refused.
    if (forced.getStore()) counted.inSlot++;
    return exclusive(fn);
  };
  engine.read = (fn) => {
    counted.asked++;
    // Somebody in the slot, who leaves again without waiting for this reader.
    void exclusive(() => Promise.resolve()).catch(() => {});
    return forced.run(true, () => read(fn));
  };
  return counted;
}
