import { appLogger, type Log, scopedLog } from './logging.ts';

/** One exit boundary for normal termination, restarts and fatal runtime errors. */
export function createTermination(options: {
  close(): Promise<void>;
  exit?: (code: number) => void;
  log?: Log;
}) {
  let closing: Promise<void> | undefined;
  let terminating: Promise<void> | undefined;
  let stopWatching: (() => void) | undefined;
  let failed = false;
  const log = options.log ?? scopedLog('server');
  const exit = options.exit ?? Deno.exit;

  function shutdown(code = 0): Promise<void> {
    return closing ??= Promise.resolve().then(async () => {
      try {
        await options.close();
        await appLogger().flush();
      } finally {
        stopWatching?.();
      }
      exit(failed ? 1 : code);
    });
  }

  function terminate(code: number): Promise<void> {
    return terminating ??= shutdown(code).catch(async (error) => {
      log.event('server_error', { error });
      await appLogger().flush();
      exit(1);
    });
  }

  function watchProcess(): () => void {
    if (stopWatching) return stopWatching;
    const signals = ['SIGTERM', 'SIGINT'] as const;
    function onSignal() {
      void terminate(0);
    }
    function onFatal(event: Event) {
      // Deno's default fatal path can tear down Node-API while an admitted
      // DuckDB read is still fetching chunks. Keep the runtime alive to drain.
      event.preventDefault();
      failed = true;
      const error = event.type === 'error'
        ? (event as ErrorEvent).error ?? (event as ErrorEvent).message
        : (event as PromiseRejectionEvent).reason;
      log.event('server_error', { error });
      void terminate(1);
    }
    // A failed registration must release all earlier registrations.
    using rollback = new DisposableStack();
    addEventListener('error', onFatal);
    rollback.defer(() => removeEventListener('error', onFatal));
    addEventListener('unhandledrejection', onFatal);
    rollback.defer(() => removeEventListener('unhandledrejection', onFatal));
    for (const signal of signals) {
      Deno.addSignalListener(signal, onSignal);
      rollback.defer(() => Deno.removeSignalListener(signal, onSignal));
    }
    const listeners = rollback.move();
    function unwatch() {
      if (stopWatching === unwatch) stopWatching = undefined;
      listeners.dispose();
    }
    return stopWatching = unwatch;
  }

  function restartAfter(completed: Promise<void>) {
    function restart() {
      log.event('restart_requested', {
        reason:
          'First admin created; start Melofon again if no service manager is running',
      });
      return terminate(75);
    }
    // A disconnected client cannot keep the newly configured server running in
    // setup mode. Either completion outcome means the transport is finished.
    void completed.then(restart, restart);
  }
  return { shutdown, restartAfter, watchProcess };
}
