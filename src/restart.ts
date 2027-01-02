import { appLogger, type Log, scopedLog } from './logging.ts';

// A failed server may be stuck before its service manager knows to stop it.
const FATAL_SHUTDOWN_GRACE_MS = 10_000;

export type ScheduleTimeout = (
  expire: () => void,
  delayMs: number,
) => () => void;

function scheduleTimeout(expire: () => void, delayMs: number) {
  const timer = setTimeout(expire, delayMs);
  return () => clearTimeout(timer);
}

function scheduleUnref(expire: () => void, delayMs: number) {
  const timer = setTimeout(expire, delayMs);
  Deno.unrefTimer(timer);
  return () => clearTimeout(timer);
}

const STOP_REPORT_AFTER_MS = 5_000;
const STOP_LOOK_MS = 250;
const STOP_REPORTS = 10;

/** Says what a slow stop waits for, and again when that has changed. It only
 * looks: nothing is ended, and its timer keeps nothing alive. */
export function reportSlowStop(
  waitingFor: () => string[],
  log: Log,
  schedule: ScheduleTimeout = scheduleUnref,
): () => void {
  let told = '', reports = 0;
  function look() {
    const names = waitingFor();
    if (names.length && names.join() !== told) {
      told = names.join();
      reports++;
      log.event('shutdown_waiting', { waitingFor: names });
    }
    if (reports < STOP_REPORTS) cancel = schedule(look, STOP_LOOK_MS);
  }
  let cancel = schedule(look, STOP_REPORT_AFTER_MS);
  return () => cancel();
}

/** One exit boundary for normal termination, restarts and fatal runtime errors. */
export function createTermination(options: {
  close(): Promise<void>;
  exit?: (code: number) => void;
  log?: Log;
  pendingReleases?: () => string[];
  scheduleFatalTimeout?: ScheduleTimeout;
  /** What a stop is waiting for at this moment. */
  waitingFor?: () => string[];
  scheduleStopReport?: ScheduleTimeout;
}) {
  let closing: Promise<void> | undefined;
  let terminating: Promise<void> | undefined;
  let stopWatching: (() => void) | undefined;
  let cancelFatalTimeout: (() => void) | undefined;
  let failed = false;
  let exited = false;
  const log = options.log ?? scopedLog('server');
  const exit = options.exit ?? Deno.exit;
  const scheduleFatalTimeout = options.scheduleFatalTimeout ?? scheduleTimeout;

  function finishExit(code: number) {
    if (exited) return;
    exited = true;
    cancelFatalTimeout?.();
    try {
      stopWatching?.();
    } finally {
      exit(failed ? 1 : code);
    }
  }

  function forceFatalExit() {
    try {
      log.event('fatal_shutdown_timeout', {
        pendingReleases: options.pendingReleases?.() ?? [],
      });
    } finally {
      // The deadline includes the log flush. Never wait for the sink here.
      finishExit(1);
    }
  }

  function shutdown(code = 0): Promise<void> {
    return closing ??= Promise.resolve().then(async () => {
      // A stop after an internal error has its own limit and its own line.
      const endReport = failed ? undefined : reportSlowStop(
        () => options.waitingFor?.() ?? [],
        log,
        options.scheduleStopReport,
      );
      try {
        await options.close();
        await appLogger().flush();
      } catch (error) {
        // A process-triggered shutdown still owns its error logging and exit.
        if (!terminating) stopWatching?.();
        throw error;
      } finally {
        endReport?.();
      }
      finishExit(code);
    });
  }

  function terminate(code: number): Promise<void> {
    return terminating ??= shutdown(code).catch(async (error) => {
      if (exited) return;
      try {
        log.event('server_error', { error });
        await appLogger().flush();
      } finally {
        finishExit(1);
      }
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
      if (!failed) {
        failed = true;
        cancelFatalTimeout = scheduleFatalTimeout(
          forceFatalExit,
          FATAL_SHUTDOWN_GRACE_MS,
        );
      }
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
