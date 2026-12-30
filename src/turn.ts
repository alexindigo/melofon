/** Work that must not overlap, in the order it asked. */
export interface Turn {
  /** Waits for its turn. A signal ends only the wait. */
  run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Whether somebody has the turn or waits for it. */
  readonly taken: boolean;
}

export function createTurn(): Turn {
  let last: Promise<unknown> = Promise.resolve();
  let count = 0;
  function run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = Promise.withResolvers<T>();
    let started = false;
    const leave = () => {
      if (!started) result.reject(signal!.reason);
    };
    signal?.addEventListener('abort', leave, { once: true });
    if (signal?.aborted) leave();
    count++;
    last = last.then(async () => {
      try {
        if (signal?.aborted) return;
        started = true;
        result.resolve(await work());
      } catch (error) {
        result.reject(error);
      } finally {
        signal?.removeEventListener('abort', leave);
        count--;
      }
    });
    return result.promise;
  }
  return {
    run,
    get taken() {
      return count > 0;
    },
  };
}
