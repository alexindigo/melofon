import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from '@std/assert';
import { appLogger, createLogger, installLogger } from '../src/logging.ts';
import { createReleaseSet, releaseOrThrow } from '../src/releases.ts';
import { createTermination } from '../src/restart.ts';
import { startServer } from '../src/server.ts';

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
