import { engineForTesting } from '../../src/store/engine.ts';

/** Whatever a test keeps waiting. Closing waits for it, too. So let go of all
 * of it in the `finally` before the close: then a failed test says so. */
export function createHolds() {
  const held: (() => void)[] = [];
  function hold(): { promise: Promise<void>; release(): void } {
    const { promise, resolve } = Promise.withResolvers<void>();
    held.push(resolve);
    return { promise, release: resolve };
  }
  return {
    hold,
    /** Somebody is in the slot of this store until the returned function is
     * called. */
    occupy(store: object): () => Promise<void> {
      const { promise, release } = hold();
      const slot = engineForTesting(store).exclusive(() => promise);
      return () => (release(), slot);
    },
    releaseAll(): void {
      for (const release of held) release();
    },
  };
}
