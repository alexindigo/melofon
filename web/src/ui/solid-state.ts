import { createSignal } from 'solid-js';
import { createState, type State } from '../client/state.ts';

/** Keep the synchronous owner contract; track view reads by top-level key. */
export function solidState<T extends object>(initial: T): State<T> {
  const owner = createState(initial);
  const signals = new Map<keyof T, ReturnType<typeof revisionSignal>>();
  let previous = owner.state;

  function revisionSignal() {
    return createSignal(0);
  }

  owner.subscribe(function notify(current) {
    const last = previous;
    previous = current;
    for (const [key, [, bump]] of signals) {
      if (!Object.is(last[key], current[key])) bump((version) => version + 1);
    }
  });

  const state = new Proxy({ ...initial }, {
    get(_target, property) {
      const key = property as keyof T;
      let revision = signals.get(key);
      if (!revision) {
        revision = revisionSignal();
        signals.set(key, revision);
      }
      revision[0]();
      return owner.state[key];
    },
  });
  return { ...owner, state };
}
