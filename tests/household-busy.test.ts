// Synthetic observations test pure logic only; real fault proof is manual.
import { assertEquals, assertThrows } from '@std/assert';
import {
  type BusySample,
  createBusyWatchdog,
  readCpuStat,
} from './household/busy.ts';

function stat(user = '123', system = '27', started = '456'): string {
  const fields = Array<string>(20).fill('0');
  fields[0] = 'R';
  fields[11] = user;
  fields[12] = system;
  fields[19] = started;
  return `42 (a command (with) closing) parentheses)) ${fields.join(' ')}\n`;
}

function sample(atMs: number, change: Partial<BusySample> = {}): BusySample {
  return {
    atMs,
    pid: 42,
    started: 456,
    ticks: atMs,
    ticksPerSecond: 1_000,
    quiet: true,
    writeHeld: false,
    restarting: false,
    serverSilentMs: 0,
    hostHealthy: true,
    ...change,
  };
}

function drive(
  watchdog: ReturnType<typeof createBusyWatchdog>,
  fromMs: number,
  toMs: number,
  change: Partial<BusySample> = {},
) {
  let result = watchdog.observe(sample(fromMs, change));
  for (let atMs = fromMs + 1_000; atMs <= toMs; atMs += 1_000) {
    result = watchdog.observe(sample(atMs, change));
  }
  return result;
}

Deno.test('household busy: stat offsets follow the final command parenthesis', () => {
  assertEquals(readCpuStat(stat()), { ticks: 150, started: 456 });
  assertEquals(readCpuStat(stat('0', '0', '0')), { ticks: 0, started: 0 });
  assertEquals(readCpuStat(stat().replaceAll(' ', '\t')), {
    ticks: 150,
    started: 456,
  });
});

Deno.test('household busy: stat rejects missing, malformed and nonfinite counters', () => {
  for (
    const text of [
      '',
      '42 command R 1 2 3',
      '42 (command R 1 2 3',
      '42 (command) R 1 2 3',
      stat().replace('42 (', 'pid ('),
      stat().replace(') R ', ')R '),
      stat().replace(' R ', ' invalid '),
      stat('-1'),
      stat('1.5'),
      stat('NaN'),
      stat('Infinity'),
      stat('1e309'),
      stat('1', 'NaN'),
      stat('1', '2', 'Infinity'),
      stat('1', '2', '-1'),
      stat('9007199254740992'),
      stat('9007199254740991', '1'),
    ]
  ) assertThrows(() => readCpuStat(text), Error);
});

Deno.test('household busy: CPU uses actual elapsed ticks and the supplied frequency', () => {
  const watchdog = createBusyWatchdog();
  assertEquals(
    watchdog.observe(sample(0, { ticks: 500, ticksPerSecond: 250 })),
    {
      cpuPercent: null,
      busyMs: 0,
      noAnswerMs: 0,
      alarms: [],
    },
  );
  assertEquals(
    watchdog.observe(sample(1_500, { ticks: 875, ticksPerSecond: 250 })),
    { cpuPercent: 100, busyMs: 1_500, noAnswerMs: 0, alarms: [] },
  );
  assertEquals(
    watchdog.observe(sample(3_500, { ticks: 1_875, ticksPerSecond: 250 })),
    { cpuPercent: 200, busyMs: 3_500, noAnswerMs: 0, alarms: [] },
  );
});

Deno.test('household busy: subsecond observations retain CPU but never count it twice', () => {
  const watchdog = createBusyWatchdog();
  watchdog.observe(sample(0));
  assertEquals(watchdog.observe(sample(500)), {
    cpuPercent: null,
    busyMs: 0,
    noAnswerMs: 0,
    alarms: [],
  });
  assertEquals(watchdog.observe(sample(1_000)).busyMs, 1_000);
  assertEquals(watchdog.observe(sample(1_500)), {
    cpuPercent: 100,
    busyMs: 1_000,
    noAnswerMs: 0,
    alarms: [],
  });
  assertEquals(watchdog.observe(sample(2_000)).busyMs, 2_000);
  assertEquals(watchdog.observe(sample(2_000)).busyMs, 2_000);
});

Deno.test('household busy: the alarm starts at exactly 30 seconds and latches', () => {
  const watchdog = createBusyWatchdog();
  assertEquals(drive(watchdog, 0, 28_000).alarms, []);
  assertEquals(watchdog.observe(sample(29_999)), {
    cpuPercent: 100,
    busyMs: 29_999,
    noAnswerMs: 0,
    alarms: [],
  });
  // The last millisecond alone is not a new CPU window.
  assertEquals(watchdog.observe(sample(30_000)).alarms, []);
  assertEquals(watchdog.observe(sample(30_999)), {
    cpuPercent: 100,
    busyMs: 30_999,
    noAnswerMs: 0,
    alarms: ['busy-loop'],
  });
  assertEquals(watchdog.observe(sample(31_999)).alarms, []);

  const exact = createBusyWatchdog();
  assertEquals(drive(exact, 0, 29_000).busyMs, 29_000);
  assertEquals(exact.observe(sample(30_000)), {
    cpuPercent: 100,
    busyMs: 30_000,
    noAnswerMs: 0,
    alarms: ['busy-loop'],
  });
  assertEquals(exact.observe(sample(31_000)).alarms, []);
});

Deno.test('household busy: 90 percent is busy, lower CPU clears and rearms it', () => {
  const watchdog = createBusyWatchdog();
  for (let atMs = 0; atMs < 30_000; atMs += 1_000) {
    assertEquals(
      watchdog.observe(sample(atMs, { ticks: atMs * 0.9 })).alarms,
      [],
    );
  }
  assertEquals(watchdog.observe(sample(30_000, { ticks: 27_000 })).alarms, [
    'busy-loop',
  ]);
  assertEquals(watchdog.observe(sample(31_000, { ticks: 27_890 })), {
    cpuPercent: 89,
    busyMs: 0,
    noAnswerMs: 0,
    alarms: [],
  });
  for (let atMs = 32_000; atMs < 61_000; atMs += 1_000) {
    assertEquals(
      watchdog.observe(sample(atMs, { ticks: atMs - 3_110 })).alarms,
      [],
    );
  }
  assertEquals(
    watchdog.observe(sample(61_000, { ticks: 57_890 })).alarms,
    ['busy-loop'],
  );
});

Deno.test('household busy: demand, actual holds, restart and host stalls cannot accuse CPU', () => {
  for (
    const change of [
      { quiet: false },
      { writeHeld: true },
      { restarting: true },
      { hostHealthy: false },
    ]
  ) {
    const watchdog = createBusyWatchdog();
    drive(watchdog, 0, 29_000);
    assertEquals(watchdog.observe(sample(30_000, change)), {
      cpuPercent: 100,
      busyMs: 0,
      noAnswerMs: 0,
      alarms: [],
    });
    assertEquals(drive(watchdog, 31_000, 61_000, change).alarms, []);
    // The transition's mixed CPU window does not count as a quiet window.
    assertEquals(watchdog.observe(sample(62_000)).busyMs, 0);
    assertEquals(drive(watchdog, 63_000, 91_000).alarms, []);
    assertEquals(watchdog.observe(sample(92_000)).alarms, ['busy-loop']);
  }
});

Deno.test('household busy: a subsecond ineligible sample invalidates its whole CPU window', () => {
  const watchdog = createBusyWatchdog();
  drive(watchdog, 0, 29_000);
  assertEquals(watchdog.observe(sample(29_250, { quiet: false })).busyMs, 0);
  assertEquals(watchdog.observe(sample(29_500)).busyMs, 0);
  assertEquals(watchdog.observe(sample(30_000)), {
    cpuPercent: 100,
    busyMs: 0,
    noAnswerMs: 0,
    alarms: [],
  });
  assertEquals(watchdog.observe(sample(31_000)).busyMs, 1_000);
});

Deno.test('household busy: PID changes and PID reuse reset the CPU identity and both streaks', () => {
  for (const change of [{ pid: 43 }, { started: 457 }]) {
    const watchdog = createBusyWatchdog();
    drive(watchdog, 0, 29_000, { serverSilentMs: 10_000 });
    assertEquals(
      watchdog.observe(sample(30_000, {
        ...change,
        serverSilentMs: 10_000,
      })),
      {
        cpuPercent: null,
        busyMs: 0,
        noAnswerMs: 0,
        alarms: [],
      },
    );
    assertEquals(
      drive(watchdog, 31_000, 34_000, {
        ...change,
        serverSilentMs: 10_000,
      }).alarms,
      [],
    );
    assertEquals(
      watchdog.observe(sample(35_000, {
        ...change,
        serverSilentMs: 10_000,
      })).alarms,
      ['unanswered-without-write-hold'],
    );
    assertEquals(drive(watchdog, 36_000, 59_000, change).alarms, []);
    assertEquals(watchdog.observe(sample(60_000, change)).alarms, [
      'busy-loop',
    ]);
  }
});

Deno.test('household busy: exactly two seconds is continuous, larger gaps reset and rearm', () => {
  const watchdog = createBusyWatchdog();
  drive(watchdog, 0, 28_000);
  assertEquals(watchdog.observe(sample(30_000)).alarms, ['busy-loop']);
  assertEquals(watchdog.observe(sample(32_001)), {
    cpuPercent: 100,
    busyMs: 0,
    noAnswerMs: 0,
    alarms: [],
  });
  assertEquals(drive(watchdog, 33_001, 61_001).alarms, []);
  assertEquals(watchdog.observe(sample(62_001)).alarms, ['busy-loop']);
});

Deno.test('household busy: regressing ticks reset CPU even inside an unfinished window', () => {
  const watchdog = createBusyWatchdog();
  drive(watchdog, 0, 29_000);
  watchdog.observe(sample(29_500, { ticks: 30_000 }));
  // Still above the CPU anchor, but lower than the last observation.
  assertEquals(watchdog.observe(sample(29_750, { ticks: 29_750 })), {
    cpuPercent: null,
    busyMs: 0,
    noAnswerMs: 0,
    alarms: [],
  });
  assertEquals(watchdog.observe(sample(30_000)).busyMs, 0);
  assertEquals(watchdog.observe(sample(30_750)).busyMs, 1_000);
});

Deno.test('household busy: unanswered is independent of quiet and CPU and starts at five observed seconds', () => {
  const watchdog = createBusyWatchdog();
  const silent = { quiet: false, ticks: 0, serverSilentMs: 1_000 };
  assertEquals(drive(watchdog, 0, 4_000, silent), {
    cpuPercent: 0,
    busyMs: 0,
    noAnswerMs: 4_000,
    alarms: [],
  });
  assertEquals(watchdog.observe(sample(4_999, silent)).alarms, []);
  assertEquals(watchdog.observe(sample(5_000, silent)), {
    cpuPercent: 0,
    busyMs: 0,
    noAnswerMs: 5_000,
    alarms: ['unanswered-without-write-hold'],
  });
  assertEquals(watchdog.observe(sample(6_000, silent)).alarms, []);
});

Deno.test('household busy: fresh health, holds, restart and unhealthy host reset unanswered', () => {
  for (
    const change of [
      { serverSilentMs: 999 },
      { writeHeld: true },
      { restarting: true },
      { hostHealthy: false },
    ]
  ) {
    const watchdog = createBusyWatchdog();
    const silent = { serverSilentMs: 1_000 };
    assertEquals(drive(watchdog, 0, 5_000, silent).alarms, [
      'unanswered-without-write-hold',
    ]);
    assertEquals(
      watchdog.observe(sample(6_000, { ...silent, ...change })).noAnswerMs,
      0,
    );
    assertEquals(watchdog.observe(sample(7_000, silent)).noAnswerMs, 0);
    assertEquals(drive(watchdog, 8_000, 11_000, silent).alarms, []);
    assertEquals(watchdog.observe(sample(12_000, silent)).alarms, [
      'unanswered-without-write-hold',
    ]);
  }
});

Deno.test('household busy: silence starts only after the first qualifying observation', () => {
  const watchdog = createBusyWatchdog();
  watchdog.observe(sample(0));
  assertEquals(
    watchdog.observe(sample(1_000, { serverSilentMs: 999 })).noAnswerMs,
    0,
  );
  assertEquals(
    watchdog.observe(sample(2_000, { serverSilentMs: 1_000 })).noAnswerMs,
    0,
  );
  assertEquals(
    drive(watchdog, 3_000, 6_000, { serverSilentMs: 10_000 }).alarms,
    [],
  );
  assertEquals(
    watchdog.observe(sample(7_000, { serverSilentMs: 10_000 })).alarms,
    [
      'unanswered-without-write-hold',
    ],
  );
});

Deno.test('household busy: unanswered gaps discard unobserved time and rearm', () => {
  const watchdog = createBusyWatchdog();
  const silent = { serverSilentMs: 10_000 };
  drive(watchdog, 0, 5_000, silent);
  assertEquals(watchdog.observe(sample(7_001, silent)).noAnswerMs, 0);
  assertEquals(watchdog.observe(sample(9_001, silent)).noAnswerMs, 2_000);
  assertEquals(watchdog.observe(sample(11_001, silent)).noAnswerMs, 4_000);
  assertEquals(watchdog.observe(sample(12_001, silent)).alarms, [
    'unanswered-without-write-hold',
  ]);
});

Deno.test('household busy: tick resets do not erase independent unanswered observations', () => {
  const watchdog = createBusyWatchdog();
  const silent = { serverSilentMs: 10_000 };
  drive(watchdog, 0, 4_000, silent);
  assertEquals(watchdog.observe(sample(5_000, { ...silent, ticks: 0 })), {
    cpuPercent: null,
    busyMs: 0,
    noAnswerMs: 5_000,
    alarms: ['unanswered-without-write-hold'],
  });
});

Deno.test('household busy: alarm latches clear independently', () => {
  const watchdog = createBusyWatchdog();
  const silent = { serverSilentMs: 10_000 };
  assertEquals(drive(watchdog, 0, 5_000, silent).alarms, [
    'unanswered-without-write-hold',
  ]);
  assertEquals(drive(watchdog, 6_000, 30_000, silent).alarms, ['busy-loop']);
  // Fresh health clears only unanswered; the CPU alarm stays latched.
  assertEquals(watchdog.observe(sample(31_000)).alarms, []);
  assertEquals(watchdog.observe(sample(32_000, silent)).noAnswerMs, 0);
  assertEquals(drive(watchdog, 33_000, 37_000, silent).alarms, [
    'unanswered-without-write-hold',
  ]);
  // Idle CPU clears only busy; the no-answer alarm stays latched.
  assertEquals(
    watchdog.observe(sample(38_000, { ...silent, ticks: 37_000 })).alarms,
    [],
  );
  assertEquals(
    drive(watchdog, 39_000, 67_000, {
      ...silent,
      ticks: 37_000,
    }).alarms,
    [],
  );
  for (let atMs = 68_000; atMs < 97_000; atMs += 1_000) {
    assertEquals(
      watchdog.observe(sample(atMs, {
        ...silent,
        ticks: atMs - 30_000,
      })).alarms,
      [],
    );
  }
  assertEquals(
    watchdog.observe(sample(97_000, {
      ...silent,
      ticks: 67_000,
    })).alarms,
    ['busy-loop'],
  );
});

Deno.test('household busy: a clock moving backwards resets both observed streaks', () => {
  const watchdog = createBusyWatchdog();
  drive(watchdog, 0, 4_000, { serverSilentMs: 10_000 });
  assertEquals(watchdog.observe(sample(3_000, { serverSilentMs: 10_000 })), {
    cpuPercent: null,
    busyMs: 0,
    noAnswerMs: 0,
    alarms: [],
  });
});

Deno.test('household busy: a tick-frequency change needs a new CPU window', () => {
  const watchdog = createBusyWatchdog();
  drive(watchdog, 0, 4_000, { serverSilentMs: 10_000 });
  assertEquals(
    watchdog.observe(sample(5_000, {
      ticksPerSecond: 250,
      serverSilentMs: 10_000,
    })),
    {
      cpuPercent: null,
      busyMs: 0,
      noAnswerMs: 5_000,
      alarms: ['unanswered-without-write-hold'],
    },
  );
  assertEquals(
    watchdog.observe(sample(6_000, {
      ticks: 5_250,
      ticksPerSecond: 250,
      serverSilentMs: 10_000,
    })),
    {
      cpuPercent: 100,
      busyMs: 1_000,
      noAnswerMs: 6_000,
      alarms: [],
    },
  );
});

Deno.test('household busy: caller mutation cannot rewrite the prior observation', () => {
  const watchdog = createBusyWatchdog();
  const before = sample(0, { serverSilentMs: 1_000 });
  watchdog.observe(before);
  before.atMs = 1_000;
  before.ticks = 1_000;
  before.started = 999;
  before.writeHeld = true;
  assertEquals(watchdog.observe(sample(1_000, { serverSilentMs: 1_000 })), {
    cpuPercent: 100,
    busyMs: 1_000,
    noAnswerMs: 1_000,
    alarms: [],
  });
});
