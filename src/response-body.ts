import type { IdleLimit } from './body-idle.ts';

/** Resource cleanup failed, independently of whether delivery also failed. */
export class ResponseBodyCleanupError extends AggregateError {
  constructor(
    readonly originalFailure: { error: unknown } | undefined,
    readonly cleanupErrors: readonly unknown[],
  ) {
    super([
      ...(originalFailure ? [originalFailure.error] : []),
      ...cleanupErrors,
    ], 'Response body cleanup failed');
    this.name = 'ResponseBodyCleanupError';
  }
}

/** Own a body through the producer's cleanup, including an unread body. With
 * `idle`, it also ends when its next piece is not asked for in time. */
export function ownResponseBody<T>(
  source: ReadableStream<T>,
  cleanup: () => void | Promise<void> = () => {},
  signal?: AbortSignal,
  idle?: IdleLimit,
) {
  const reader = source.getReader();
  const receipt = Promise.withResolvers<void>();
  // An unread response may fail before anyone observes its receipt.
  void receipt.promise.catch(() => {});
  let finishing: Promise<void> | undefined;
  let reading: Promise<ReadableStreamReadResult<T>> | undefined;
  let sourceFailure: { error: unknown } | undefined;
  let controller: ReadableStreamDefaultController<T>;

  function finish(
    cancel: boolean,
    reason?: unknown,
    failure?: { error: unknown },
  ) {
    if (finishing) return finishing;
    // Install ownership before invoking cancel/cleanup, which can reenter.
    finishing = receipt.promise;
    unread?.stop();
    signal?.removeEventListener('abort', abort);
    void (async function settle() {
      let originalFailure: { error: unknown } | undefined;
      const cleanupErrors: unknown[] = [];
      let cancelFailure: { error: unknown } | undefined;
      function record(error: unknown, cleanupFailure: boolean) {
        if (error instanceof ResponseBodyCleanupError) {
          originalFailure ??= error.originalFailure;
          for (const cleanupError of error.cleanupErrors) {
            if (!cleanupErrors.includes(cleanupError)) {
              cleanupErrors.push(cleanupError);
            }
          }
        } else if (cleanupFailure) {
          if (!cleanupErrors.includes(error)) cleanupErrors.push(error);
        } else {
          originalFailure ??= { error };
        }
      }
      if (cancel) {
        try {
          await reader.cancel(reason);
        } catch (error) {
          cancelFailure = { error };
        }
      }
      if (reading) {
        try {
          await reading;
        } catch (error) {
          sourceFailure = { error };
        }
      }
      if (failure) record(failure.error, false);
      if (sourceFailure) record(sourceFailure.error, false);
      // cancel() on an already-errored reader rejects with its stored source
      // error; it did not call (or fail) a producer cancellation callback.
      if (
        cancelFailure &&
        (!sourceFailure || !Object.is(cancelFailure.error, sourceFailure.error))
      ) record(cancelFailure.error, true);
      reader.releaseLock();
      try {
        await cleanup();
      } catch (error) {
        record(error, true);
      }
      if (cleanupErrors.length) {
        throw new ResponseBodyCleanupError(originalFailure, cleanupErrors);
      }
      if (originalFailure) throw originalFailure.error;
    })().then(receipt.resolve, receipt.reject);
    return finishing;
  }

  function close(reason?: unknown): Promise<void> {
    const joined = finish(true, reason);
    void joined.then(
      () =>
        controller.error(
          reason ?? new DOMException('Body closed', 'AbortError'),
        ),
      (error) => controller.error(error),
    );
    return joined;
  }
  function abort() {
    void close(signal?.reason).catch(() => {});
  }
  const unread = idle?.(() => {
    void close(new DOMException('Answer stopped being read', 'TimeoutError'))
      .catch(() => {});
  });
  async function cancel(reason: unknown) {
    try {
      await finish(true, reason);
    } catch (error) {
      // The receipt retains delivery failure. A downstream owner joining
      // cancellation must see only failures of cleanup itself.
      if (error instanceof ResponseBodyCleanupError) throw error;
    }
  }
  // Observe before start can cancel an already-errored source through an
  // already-aborted signal. The observer records delivery errors even while
  // another termination path owns settlement.
  void reader.closed.catch(async function unreadFailure(error) {
    sourceFailure = { error };
    if (finishing) return;
    try {
      await finish(false, undefined, { error });
    } catch (failure) {
      controller.error(failure);
    }
  });
  const stream = new ReadableStream<T>({
    start(value) {
      controller = value;
      unread?.start();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    },
    async pull(value) {
      if (finishing) return;
      unread?.stop();
      let chunk: ReadableStreamReadResult<T>;
      try {
        reading = reader.read();
        chunk = await reading;
      } catch (error) {
        sourceFailure = { error };
        reading = undefined;
        try {
          await finish(false, undefined, { error });
        } catch (failure) {
          value.error(failure);
        }
        return;
      }
      reading = undefined;
      if (finishing) return;
      if (!chunk.done) {
        value.enqueue(chunk.value);
        unread?.start();
        return;
      }
      try {
        await finish(false);
        value.close();
      } catch (error) {
        value.error(error);
      }
    },
    cancel,
  }, { highWaterMark: 0 });
  return { stream, close, settled: receipt.promise };
}
