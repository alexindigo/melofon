// See forced-views.ts. A test file opens its stores itself, so this waits for
// the moment in which a store is registered with its engine.
import type { Engine } from '../../src/store/engine.ts';
import { type ForcedReads, forceViews } from './forced-views.ts';

const all: ForcedReads[] = [];
const { set } = WeakMap.prototype;
WeakMap.prototype.set = function (key, value) {
  if (value && typeof value === 'object' && 'retainWrite' in value) {
    all.push(forceViews(value as Engine));
  }
  return set.call(this, key, value);
};
addEventListener('unload', () => {
  const sum = (of: keyof ForcedReads) => all.reduce((n, c) => n + c[of], 0);
  if (all.length) {
    console.log(
      `forced views: ${sum('asked')} reads, ${
        sum('inSlot')
      } in the slot, ${all.length} stores`,
    );
  }
});
