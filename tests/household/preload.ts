// Loaded before main.ts in the household session only. Counts live timers and
// listeners, which no supported runtime interface reports, and answers the
// driver's `__household()` through the inspector. No application behavior.
type Timer = ReturnType<typeof setTimeout>;
const timeouts = new Set<unknown>();
const intervals = new Set<unknown>();
const original = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
};

globalThis.setTimeout = ((
  callback: (...args: unknown[]) => void,
  delay?: number,
  ...args: unknown[]
) => {
  const timer = original.setTimeout(() => {
    timeouts.delete(timer);
    callback(...args);
  }, delay);
  timeouts.add(timer);
  return timer;
}) as unknown as typeof setTimeout;
globalThis.setInterval = ((
  callback: (...args: unknown[]) => void,
  delay?: number,
  ...args: unknown[]
) => {
  const timer = original.setInterval(callback, delay, ...args);
  intervals.add(timer);
  return timer;
}) as unknown as typeof setInterval;
const clear = (timer?: Timer) => {
  timeouts.delete(timer);
  intervals.delete(timer);
  original.clearTimeout(timer);
};
globalThis.clearTimeout = clear as typeof clearTimeout;
globalThis.clearInterval = clear as typeof clearInterval;

// Listeners die with their target, so only targets still reachable count.
const targets = new Set<WeakRef<EventTarget>>();
const known = new WeakMap<EventTarget, Map<string, Set<unknown>>>();
const forgotten = new FinalizationRegistry<WeakRef<EventTarget>>((ref) => {
  targets.delete(ref);
});
for (const prototype of [EventTarget.prototype, AbortSignal.prototype]) {
  const { addEventListener, removeEventListener } = prototype;
  const depth = { value: 0 };
  prototype.addEventListener = function (
    this: EventTarget,
    ...args: Parameters<typeof addEventListener>
  ) {
    const [type, listener, options] = args;
    const self = this ?? globalThis;
    if (listener && depth.value++ === 0) {
      let types = known.get(self);
      if (!types) {
        known.set(self, types = new Map());
        const ref = new WeakRef(self);
        targets.add(ref);
        forgotten.register(self, ref);
      }
      let listeners = types.get(type);
      if (!listeners) types.set(type, listeners = new Set());
      listeners.add(listener);
      if (typeof options === 'object' && options?.once) {
        addEventListener.call(self, type, () => {
          known.get(self)?.get(type)?.delete(listener);
        }, { once: true });
      }
    }
    try {
      return addEventListener.apply(self, args);
    } finally {
      depth.value = 0;
    }
  } as typeof addEventListener;
  prototype.removeEventListener = function (
    this: EventTarget,
    ...args: Parameters<typeof removeEventListener>
  ) {
    const self = this ?? globalThis;
    known.get(self)?.get(args[0])?.delete(args[1]);
    return removeEventListener.apply(self, args);
  } as typeof removeEventListener;
}

Object.defineProperty(globalThis, '__household', {
  value() {
    (globalThis as { gc?: () => void }).gc?.();
    let listeners = 0;
    for (const ref of targets) {
      for (const set of known.get(ref.deref()!)?.values() ?? []) {
        listeners += set.size;
      }
    }
    const memory = Deno.memoryUsage();
    return JSON.stringify({
      timeouts: timeouts.size,
      intervals: intervals.size,
      listeners,
      heapUsed: memory.heapUsed,
      external: memory.external,
    });
  },
});
