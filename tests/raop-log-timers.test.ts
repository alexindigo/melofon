import { assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  createFfiSpawn,
  createFfiStream,
  raopFfiInternals,
  shutdownNativeLogging,
} from '../src/boots/raop-ffi.ts';
import type {
  AirplayInput,
  AirplayProfile,
} from '../src/boots/airplay-profile.ts';
import { queueClock } from './helpers/queue-clock.ts';
import { processOutput } from './helpers/fixture-process.ts';

function fixture() {
  const time = queueClock();
  const buffers: Uint8Array[] = [];
  const calls: { name: string; delays: number[] }[] = [];
  const freeing = Promise.withResolvers<number>();
  let held = false;
  let allocationFails = false;
  let freeFails = false;
  const symbols = new Proxy({}, {
    get(_target, key: string) {
      return (...args: unknown[]) => {
        calls.push({ name: key, delays: time.delays() });
        if (key === 'raop_log_poll') {
          buffers.push(args[0] as Uint8Array);
          return 0;
        }
        if (
          ['raop_new', 'raop_stream_new', 'raop_stream_attach'].includes(key)
        ) {
          return allocationFails ? null : Deno.UnsafePointer.create(1n);
        }
        if (key === 'raop_free' || key === 'raop_stream_free') {
          return held ? freeing.promise : Promise.resolve(freeFails ? -1 : 0);
        }
        if (
          ['raop_stream_id', 'raop_stream_epoch', 'raop_attachment_id']
            .includes(key)
        ) return 1n;
        return 0;
      };
    },
  });
  const dlopen = Deno.dlopen;
  Reflect.set(Deno, 'dlopen', () => ({ symbols, close() {} }));
  try {
    raopFfiInternals.loadLibrary({ event() {} }, time.clock);
  } finally {
    Reflect.set(Deno, 'dlopen', dlopen);
  }
  return {
    ...time,
    buffers,
    calls,
    spawn: createFfiSpawn({ event() {} }),
    holdFree() {
      held = true;
    },
    releaseFree() {
      held = false;
      freeing.resolve(0);
    },
    failAllocation() {
      allocationFails = true;
    },
    failFree() {
      freeFails = true;
    },
    [Symbol.dispose]() {
      shutdownNativeLogging();
      assertEquals(time.delays(), [], 'shutdown releases the diagnostic timer');
    },
  };
}

const profile = {
  host: '127.0.0.1',
  name: 'clock-test',
  port: 7000,
  devtype: 'other',
  encrypt: false,
  wantedMetadata: 0,
} as AirplayProfile;
const input = {
  volume: 50,
  positionMs: 0,
  lengthMs: 10000,
  title: '',
  artist: '',
} as AirplayInput;

Deno.test('native log timer: idle polling is once a second and reuses the same buffer', () => {
  using f = fixture();
  assertEquals(f.delays(), [1000]);
  const polls = f.buffers.length;
  f.advance(999);
  assertEquals(f.buffers.length, polls);
  f.advance(1);
  assertEquals(f.buffers.length, polls + 1);
  f.advance(1000);
  assertEquals(new Set(f.buffers).size, 1);
  assertEquals(f.delays(), [1000]);
});

/** A failed native free intentionally keeps its lease until process restart. */
export async function verifyFailedNativeFree(kind: string) {
  const f = fixture();
  assertEquals(f.delays(), [1000]);
  const owner = kind === 'stream'
    ? createFfiStream({ event() {} })
    : f.spawn(() => {}).transport;
  f.failFree();
  const failure = kind === 'stream'
    ? 'RAOP stream release failed'
    : 'cleanup not proven';
  await assertRejects(() => owner.close(), Error, failure);
  shutdownNativeLogging();
  assertEquals(
    f.delays(),
    [25],
    'failed free must retain fast logging and the consumer',
  );
  await assertRejects(() => owner.close(), Error, failure);
  assertEquals(
    f.delays(),
    [25],
    'memoized failed close cannot release the lease',
  );
}

for (const kind of ['handle', 'stream']) {
  Deno.test(`native log timer: failed ${kind} free retains the fast pace until restart`, async () => {
    const result = await processOutput((signal) =>
      new Deno.Command(Deno.execPath(), {
        args: [
          'run',
          '--frozen',
          '--cached-only',
          '-A',
          'tests/fixtures/raop-log-free-failure.ts',
          kind,
        ],
        stdout: 'piped',
        stderr: 'piped',
        signal,
      }).output()
    );
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}

Deno.test('native log timer: repeated drains share one buffer across ticks', () => {
  using f = fixture();
  raopFfiInternals.drainLogs();
  f.advance(1000);
  raopFfiInternals.drainLogs();
  assertEquals(new Set(f.buffers).size, 1);
});

Deno.test('native log timer: fast before handle allocation/start, through asynchronous free, then idle', async () => {
  using f = fixture();
  const driver = f.spawn(() => {});
  try {
    assertEquals(f.calls.find((c) => c.name === 'raop_new')?.delays, [25]);
    await driver.start(profile, input);
    assertEquals(f.calls.find((c) => c.name === 'raop_start_v2')?.delays, [25]);
    f.advance(25);
    assertEquals(f.delays(), [25]);
    f.holdFree();
    const closing = driver.transport.close();
    assertEquals(f.calls.find((c) => c.name === 'raop_free')?.delays, [25]);
    assertEquals(f.delays(), [25]);
    f.releaseFree();
    await closing;
    assertEquals(f.delays(), [1000]);
  } finally {
    f.releaseFree();
    await driver.transport.close();
  }
});

Deno.test('native log timer: streams and attachments retain the fast pace until the last native free', async () => {
  using f = fixture();
  const stream = createFfiStream({ event() {} });
  const attached = stream.attach(() => {});
  const driver = f.spawn(() => {});
  try {
    assertEquals(f.calls.find((c) => c.name === 'raop_stream_new')?.delays, [
      25,
    ]);
    assertEquals(f.calls.find((c) => c.name === 'raop_stream_attach')?.delays, [
      25,
    ]);
    await attached.start(profile, input);
    await driver.transport.close();
    assertEquals(f.delays(), [25], 'the stream still owns native work');
    await stream.close();
    assertEquals(f.calls.find((c) => c.name === 'raop_stream_free')?.delays, [
      25,
    ]);
    assertEquals(f.delays(), [1000]);
  } finally {
    await driver.transport.close();
    await stream.close();
  }
});

Deno.test('native log timer: failed allocations return to idle without leaking a fast timer', () => {
  using f = fixture();
  f.failAllocation();
  assertThrows(() => f.spawn(() => {}), Error, 'raop_new failed');
  assertEquals(f.calls.find((c) => c.name === 'raop_new')?.delays, [25]);
  assertEquals(f.delays(), [1000]);
  assertThrows(
    () => createFfiStream({ event() {} }),
    Error,
    'raop_stream_new failed',
  );
  assertEquals(f.calls.find((c) => c.name === 'raop_stream_new')?.delays, [25]);
  assertEquals(f.delays(), [1000]);
});
