import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from '@std/assert';
import { appLogger, createLogger, installLogger } from '../src/logging.ts';
import { createReleaseSet, releaseOrThrow } from '../src/releases.ts';
import { createOperationScope } from '../src/operations.ts';
import { createTermination, reportSlowStop } from '../src/restart.ts';
import { startServer } from '../src/server.ts';
import { openStore } from '../src/store/index.ts';
import { reservePorts } from './helpers/ports.ts';

function fatalTimer() {
  let armed: (() => void) | undefined;
  const delays: number[] = [];
  return {
    delays,
    get armed() {
      return armed !== undefined;
    },
    schedule(expire: () => void, delayMs: number) {
      delays.push(delayMs);
      armed = expire;
      return () => armed = undefined;
    },
    expire() {
      assert(armed, 'Fatal shutdown has no deadline');
      const expire = armed;
      armed = undefined;
      expire();
    },
  };
}

function dispatchFatal() {
  const event = new ErrorEvent('error', {
    cancelable: true,
    error: new Error('unexpected failure during drain'),
  });
  assertEquals(dispatchEvent(event), false);
}

Deno.test('a fatal error during shutdown shares the drain and changes the exit status', async () => {
  const drain = Promise.withResolvers<void>();
  const sequence: string[] = [];
  const timer = fatalTimer();
  const options = {
    scheduleFatalTimeout: timer.schedule,
    close() {
      sequence.push('close');
      return drain.promise;
    },
    exit(code: number) {
      sequence.push(`exit:${code}`);
    },
  };
  const termination = createTermination(options);
  const dispose = termination.watchProcess();
  const closing = termination.shutdown();
  try {
    await Promise.resolve();
    dispatchFatal();
    assertStrictEquals(termination.shutdown(), closing);
    assertEquals(sequence, ['close']);
    assertEquals(timer.delays, [10_000]);
  } finally {
    drain.resolve();
    await closing;
    dispose();
  }
  assertEquals(sequence, ['close', 'exit:1']);
  assertEquals(timer.armed, false);
});

Deno.test('fatal shutdown times out once and logs only the releases still pending', async () => {
  const timer = fatalTimer();
  const logger = createLogger({ sinks: { stdout() {}, stderr() {} } });
  const releases = createReleaseSet();
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const exits: number[] = [];
  releases.add('listener', () => {});
  releases.add('worker', () => {
    entered.resolve();
    return held.promise;
  }, 1);
  releases.add('store', () => {}, 2);
  const options = {
    scheduleFatalTimeout: timer.schedule,
    pendingReleases: releases.pending,
    log: logger.scope('server'),
    async close() {
      await releaseOrThrow(releases, 'Test shutdown failed');
    },
    exit: (code: number) => exits.push(code),
  };
  const termination = createTermination(options);
  const dispose = termination.watchProcess();
  try {
    dispatchFatal();
    await entered.promise;
    dispatchFatal();
    assertEquals(timer.delays, [10_000]);
    assertEquals(exits, []);
    timer.expire();
    assertEquals(exits, [1]);
    const deadlines = logger.records({ limit: 10 }).records.filter(
      ({ event }) => event === 'fatal_shutdown_timeout',
    );
    assertEquals(deadlines.map(({ fields }) => fields.pendingReleases), [
      ['worker', 'store'],
    ]);
  } finally {
    held.resolve();
    await termination.shutdown();
    dispose();
  }
  assertEquals(exits, [1]);
});

Deno.test('a fatal error bounds the wait for the actual server startup', async () => {
  const timer = fatalTimer();
  const opening = Promise.withResolvers<never>();
  const entered = Promise.withResolvers<void>();
  const exits: number[] = [];
  const options = {
    scheduleFatalTimeout: timer.schedule,
    env: {
      MELOFON_SECRET: 'fatal-startup-deadline',
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    openStore() {
      entered.resolve();
      return opening.promise;
    },
    exit: (code: number) => exits.push(code),
  };
  const starting = startServer(options);
  const failure = assertRejects(() => starting, Error, 'release test startup');
  try {
    await entered.promise;
    dispatchFatal();
    assertEquals(exits, []);
    timer.expire();
    assertEquals(exits, [1]);
  } finally {
    opening.reject(new Error('release test startup'));
    await failure;
  }
  assertEquals(exits, [1]);
});

for (const trigger of ['signal', 'restart'] as const) {
  Deno.test(`a fatal error bounds an already stuck ${trigger} shutdown`, async () => {
    const timer = fatalTimer();
    const drain = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const exits: number[] = [];
    const options = {
      scheduleFatalTimeout: timer.schedule,
      close() {
        entered.resolve();
        return drain.promise;
      },
      exit: (code: number) => exits.push(code),
    };
    const termination = createTermination(options);
    let deliverSignal: (() => void) | undefined;
    const addSignalListener = Deno.addSignalListener;
    Deno.addSignalListener = (signal, listener) => {
      addSignalListener(signal, listener);
      if (signal === 'SIGTERM') deliverSignal = listener;
    };
    let dispose: () => void;
    try {
      dispose = termination.watchProcess();
    } finally {
      Deno.addSignalListener = addSignalListener;
    }
    try {
      if (trigger === 'restart') termination.restartAfter(Promise.resolve());
      else {
        assert(deliverSignal);
        deliverSignal();
      }
      await entered.promise;
      assertEquals(timer.armed, false);
      dispatchFatal();
      assertEquals(exits, []);
      timer.expire();
      assertEquals(exits, [1]);
    } finally {
      drain.resolve();
      await termination.shutdown();
      dispose();
    }
    assertEquals(exits, [1]);
  });
}

for (const failedClose of [false, true]) {
  const after = failedClose ? 'a rejected restart drain' : 'a successful drain';
  Deno.test(`a stalled log flush after ${after} cannot defeat the fatal shutdown deadline`, async () => {
    const timer = fatalTimer();
    const entered = Promise.withResolvers<void>();
    const flushing = Promise.withResolvers<void>();
    const exits: number[] = [];
    const previous = appLogger();
    const logger = createLogger({ sinks: { stdout() {}, stderr() {} } });
    installLogger({
      ...logger,
      flush() {
        entered.resolve();
        return flushing.promise;
      },
    });
    const options = {
      scheduleFatalTimeout: timer.schedule,
      close() {
        if (failedClose) return Promise.reject(new Error('drain failed'));
        return Promise.resolve();
      },
      exit: (code: number) => exits.push(code),
    };
    const termination = createTermination(options);
    const dispose = termination.watchProcess();
    try {
      if (failedClose) termination.restartAfter(Promise.resolve());
      else dispatchFatal();
      await entered.promise;
      if (failedClose) dispatchFatal();
      assertEquals(exits, []);
      timer.expire();
      assertEquals(exits, [1]);
      assertEquals(
        logger.records({ limit: 10 }).records.at(-1)?.fields.pendingReleases,
        [],
      );
    } finally {
      flushing.resolve();
      try {
        if (failedClose) {
          await assertRejects(
            () => termination.shutdown(),
            Error,
            'drain failed',
          );
        } else await termination.shutdown();
      } finally {
        dispose();
        installLogger(previous);
      }
    }
    assertEquals(exits, [1]);
  });
}

function stopReports() {
  const logger = createLogger({ sinks: { stdout() {}, stderr() {} } });
  return {
    logger,
    log: logger.scope('server'),
    /** The names of each line, all of them warnings. */
    lines: () =>
      logger.records({ limit: 100 }).records.filter(({ event }) =>
        event === 'shutdown_waiting'
      ).map(({ level, fields }) => {
        assertEquals(level, 'warn');
        return fields.waitingFor;
      }),
  };
}

Deno.test('a slow stop says what it waits for, again when that changes, ten times at most', () => {
  const timer = fatalTimer(), { log, lines } = stopReports();
  let names: string[] = ['lookups', 'scan'];
  const end = reportSlowStop(() => names, log, timer.schedule);
  assertEquals([timer.delays, lines()], [[5000], []]);
  timer.expire();
  timer.expire();
  assertEquals(lines(), [['lookups', 'scan']]);
  names = [];
  timer.expire();
  names = ['store'];
  timer.expire();
  assertEquals(lines(), [['lookups', 'scan'], ['store']]);
  for (let i = 3; timer.armed; i++) {
    names = [`${i}`];
    timer.expire();
  }
  assertEquals([lines().length, lines().at(-1)], [10, ['10']]);
  end();

  const ended = fatalTimer();
  reportSlowStop(() => names, log, ended.schedule)();
  assertEquals(ended.armed, false);
});

Deno.test('a stop names its open releases and operations, and ends as before', async () => {
  const timer = fatalTimer(), report = stopReports();
  const previous = appLogger();
  installLogger(report.logger);
  const dir = await Deno.makeTempDir({ prefix: 'melofon-slow-stop-' });
  const held = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const exits: number[] = [];
  using reserved = reservePorts(1);
  reserved.release();
  const server = await startServer({
    env: {
      MELOFON_DATA: dir,
      MELOFON_SECRET: 'slow-stop',
      MELOFON_USER: 'admin',
      MELOFON_PASSWORD: 'slow-stop-password',
      MELOFON_LISTEN: `0.0.0.0:${reserved.ports[0]}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    exit: (code) => exits.push(code),
    scheduleStopReport: timer.schedule,
    async openStore(...args) {
      const store = await openStore(...args), close = store.close;
      store.close = async () => {
        closing.resolve();
        await held.promise;
        await close();
      };
      return store;
    },
  });
  const scope = createOperationScope('Slow stop test');
  const work = scope.run(() => held.promise);
  void scope.close();
  try {
    Deno.kill(Deno.pid, 'SIGTERM');
    await closing.promise;
    assertEquals(report.lines(), []);
    // A second signal joins the stop that is under way.
    Deno.kill(Deno.pid, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assertEquals([timer.delays, exits], [[5000], []]);
    timer.expire();
    assertEquals(report.lines(), [['store', 'Slow stop test']]);
    held.resolve();
    await Promise.all([server.shutdown(), work]);
    assertEquals([exits, timer.armed], [[0], false]);
  } finally {
    held.resolve();
    await server.shutdown();
    installLogger(previous);
    await Deno.remove(dir, { recursive: true });
  }
});
