type Unsubscribe = () => void;

export interface State<T extends object> {
  readonly state: Readonly<T>;
  subscribe(listener: (state: Readonly<T>) => void): Unsubscribe;
  subscribeKey<K extends keyof T>(
    key: K,
    listener: (value: T[K]) => void,
  ): Unsubscribe;
  update(patch: Partial<T>): void;
}

export type StateFactory = <T extends object>(initial: T) => State<T>;

export function createState<T extends object>(initial: T): State<T> {
  let snapshot: Readonly<T> = Object.freeze({ ...initial });
  const listeners = new Set<(state: Readonly<T>) => void>();

  function subscribe(listener: (state: Readonly<T>) => void): Unsubscribe {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function subscribeKey<K extends keyof T>(
    key: K,
    listener: (value: T[K]) => void,
  ): Unsubscribe {
    let last = snapshot[key];
    return subscribe(function checkKey(current) {
      const value = current[key];
      if (Object.is(value, last)) return;
      last = value;
      listener(value);
    });
  }

  function update(patch: Partial<T>): void {
    const keys = Reflect.ownKeys(patch) as (keyof T)[];
    if (!keys.some((key) => !Object.is(snapshot[key], patch[key]))) return;
    const next = snapshot = Object.freeze({ ...snapshot, ...patch });
    for (const listener of [...listeners]) {
      // A listener may synchronously write a newer snapshot (already broadcast).
      if (snapshot !== next) break;
      if (listeners.has(listener)) listener(next);
    }
  }

  return {
    get state() {
      return snapshot;
    },
    subscribe,
    subscribeKey,
    update,
  };
}
