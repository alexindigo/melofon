// The server never waits for whoever reads its log. By order, never by time.
import { assert, assertEquals } from '@std/assert';
import { appLogger, createLogger, installLogger } from '../src/logging.ts';
import { startServer } from '../src/server.ts';
import { parseLogfmt } from './helpers/logging.ts';
import { reservePorts } from './helpers/ports.ts';

/** A logger whose reader takes nothing until `go`. */
function stuck(options: { maxQueued?: number; maxQueuedBytes?: number } = {}) {
  const got: Record<'stdout' | 'stderr', string[]> = { stdout: [], stderr: [] };
  const readers = {
    stdout: Promise.withResolvers<void>(),
    stderr: Promise.withResolvers<void>(),
  };
  const going = { stdout: false, stderr: false };
  const sink = (stream: 'stdout' | 'stderr') => (line: string) => {
    got[stream].push(line);
    if (!going[stream]) return readers[stream].promise;
  };
  const log = createLogger({
    ...options,
    flushMs: 1,
    sinks: { stdout: sink('stdout'), stderr: sink('stderr') },
  });
  const read = (stream: 'stdout' | 'stderr') =>
    got[stream].map((line) => parseLogfmt(line.trimEnd()));
  return {
    log,
    read,
    payloads: (stream: 'stdout' | 'stderr') =>
      read(stream).map((r) => r.payload ?? r.event),
    async go(...streams: ('stdout' | 'stderr')[]) {
      if (!streams.length) streams = ['stdout', 'stderr'];
      for (const stream of streams) {
        going[stream] = true;
        readers[stream].resolve();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

Deno.test('log: lines wait in their order, and none is lost below the limit', async () => {
  const f = stuck();
  for (let i = 0; i < 1000; i++) {
    f.log.event('fixture_info', { payload: `${i}` });
  }
  assertEquals(f.payloads('stdout'), ['0'], 'the others wait');
  await f.go();
  assertEquals(
    f.payloads('stdout'),
    Array.from({ length: 1000 }, (_, i) => `${i}`),
  );
  assertEquals(f.log.stats().dropped, 0);
});

Deno.test('log: beyond the limit new lines are dropped, and one line tells how many', async () => {
  const f = stuck({ maxQueued: 4 });
  for (let i = 0; i < 10; i++) f.log.event('fixture_info', { payload: `${i}` });
  assertEquals(f.log.stats().dropped, 6);
  await f.go();
  f.log.event('fixture_info', { payload: 'later' });
  assertEquals(f.payloads('stdout'), [
    '0',
    '1',
    '2',
    '3',
    'log_lines_lost',
    'later',
  ]);
  const told = f.read('stdout')[4];
  assertEquals([told.lines, told.stream, told.level], ['6', 'stdout', 'warn']);
});

Deno.test('log: the limit counts bytes as well', async () => {
  const f = stuck({ maxQueuedBytes: 10000 });
  // Each has 1,600 bytes in 800 characters, and three quarters are for them.
  for (let i = 0; i < 10; i++) {
    f.log.event('fixture_info', { payload: '\u00e9'.repeat(800) });
  }
  // One is with the reader, and four wait.
  assertEquals(f.log.stats().dropped, 5);
  await f.go();
});

Deno.test('log: a line which need not wait is never dropped, whatever its size', async () => {
  const f = stuck({ maxQueuedBytes: 10000 });
  await f.go();
  const large = '\u00e9'.repeat(4096);
  f.log.event('fixture_info', { payload: large });
  f.log.event('fixture_info', { payload: 'next' });
  assertEquals(f.payloads('stdout'), [large, 'next']);
  assertEquals(f.log.stats().dropped, 0);
});

Deno.test('log: errors which were lost are told once the other stream has room', async () => {
  const f = stuck({ maxQueued: 2 });
  for (let i = 0; i < 3; i++) f.log.event('fixture_warn', { payload: `${i}` });
  for (let i = 0; i < 5; i++) f.log.event('fixture_error', { payload: `${i}` });
  assertEquals(f.log.stats().dropped, 2);
  await f.go('stderr');
  assertEquals(f.payloads('stderr'), ['0', '1', '2']);
  await f.go('stdout');
  assertEquals(f.payloads('stdout'), ['0', '1', '2', 'log_lines_lost']);
  const told = f.read('stdout')[3];
  assertEquals([told.lines, told.stream], ['2', 'stderr']);
  assertEquals(f.log.stats().dropped, 2);
});

Deno.test('log: ordinary lines are dropped before warnings and errors', async () => {
  const f = stuck({ maxQueued: 8 });
  for (let i = 0; i < 20; i++) f.log.event('fixture_info', { payload: 'info' });
  f.log.event('fixture_warn', { payload: 'warning 1' });
  f.log.event('fixture_info', { payload: 'info' });
  f.log.event('fixture_warn', { payload: 'warning 2' });
  f.log.event('fixture_error', { payload: 'error' });
  await f.go();
  assertEquals(f.payloads('stdout').slice(-3), [
    'warning 1',
    'warning 2',
    'log_lines_lost',
  ]);
  assertEquals(f.payloads('stderr'), ['error']);
});

Deno.test('log: the log inside Melofon has the dropped lines, too', () => {
  const f = stuck({ maxQueued: 1 });
  for (let i = 0; i < 9; i++) f.log.event('fixture_warn', { payload: `${i}` });
  assertEquals(f.log.stats().dropped, 7);
  assertEquals(
    f.log.records({ limit: 100 }).records.map((r) => r.fields.payload),
    ['0', '1', '2', '3', '4', '5', '6', '7', '8'],
  );
});

Deno.test('log: a flush ends without the reader, and with it once all is out', async () => {
  const f = stuck();
  f.log.event('fixture_info', { payload: 'one' });
  f.log.event('fixture_info', { payload: 'two' });
  await f.log.flush();
  assertEquals(f.payloads('stdout'), ['one']);
  const flushed = f.log.flush().then(() => f.payloads('stdout'));
  await f.go();
  assertEquals(await flushed, ['one', 'two']);
});

Deno.test('log: the code of the first start is out before the port opens', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'log-setup-' });
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  const previous = appLogger();
  const order: string[] = [];
  const serving = Promise.withResolvers<void>();
  installLogger(createLogger({
    flushMs: 60000,
    sinks: {
      async stdout(line) {
        if (!line.includes('event=setup_code')) return;
        // A slow reader. It gives the port every chance to be first.
        await Promise.race([
          serving.promise,
          new Promise((resolve) => setTimeout(resolve, 1000)),
        ]);
        order.push('code');
      },
      stderr() {},
    },
  }));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    ports.release();
    server = await startServer({
      exit() {},
      acquired(name) {
        if (name !== 'serving') return;
        order.push('serving');
        serving.resolve();
      },
      env: {
        MELOFON_DATA: dir,
        MELOFON_SECRET: 'log-setup',
        MELOFON_LISTEN: `127.0.0.1:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    assert(server.setupMode);
    assertEquals(order, ['code', 'serving']);
  } finally {
    await server?.shutdown();
    installLogger(previous);
    await Deno.remove(dir, { recursive: true });
  }
});

const flags = ['net', 'env', 'read', 'write', 'ffi', 'sys'].map((name) =>
  `--allow-${name}`
);
/** The real logger in a process of its own, with the server's permissions. */
function child(mode: string, options: Partial<Deno.CommandOptions> = {}) {
  return new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=auto',
      '--no-prompt',
      ...flags,
      'tests/fixtures/log-child.ts',
      mode,
    ],
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
    ...options,
  });
}
const lines = (text: string) =>
  text.split('\n').filter(Boolean).map((line) => parseLogfmt(line));
const numbers = (count: number) =>
  Array.from({ length: count }, (_, i) => `${i}`);

Deno.test('log: while the reader reads nothing, a request is answered, and all lines come once it reads', async () => {
  const running = child('serve').spawn();
  // Only this port is read. Nobody reads the log until the answers are here.
  const stderr = running.stderr.getReader();
  const port = parseLogfmt(
    new TextDecoder().decode((await stderr.read()).value).split('\n')[0],
  ).payload;
  for (let i = 0; i < 3; i++) {
    // Each request logs more than a pipe holds.
    const answer = await fetch(`http://127.0.0.1:${port}/`);
    assertEquals(await answer.text(), 'answered');
  }
  const [out] = await Promise.all([
    new Response(running.stdout).text(),
    fetch(`http://127.0.0.1:${port}/stop`).then((r) => r.body?.cancel())
      .catch(() => {}),
  ]);
  assertEquals((await running.status).code, 0);
  await stderr.cancel();
  assertEquals(lines(out).map((r) => r.payload), numbers(1500));
});

for (const mode of ['exit', 'throw', 'kill', 'natural'] as const) {
  Deno.test(`log: all lines of one turn are out before the process ends by ${mode}`, async () => {
    const { stdout, stderr } = await child(mode).output();
    assertEquals(
      lines(new TextDecoder().decode(stdout)).map((r) => r.payload),
      numbers(10),
    );
    assert(new TextDecoder().decode(stderr).includes('payload=reason'));
  });
}

for (const mode of ['stuck-flush', 'stuck-throw', 'stuck-exit'] as const) {
  Deno.test(`log: a stuck reader does not keep the process from its end: ${mode}`, async () => {
    const running = child(mode).spawn();
    // It ends although its log was never read.
    const { code } = await running.status;
    assertEquals(code, mode === 'stuck-throw' ? 1 : 7);
    await running.stdout.cancel();
    await running.stderr.cancel();
  });
}

Deno.test('log: a regular file gets the same lines', async () => {
  const path = await Deno.makeTempFile({ prefix: 'log-file-' });
  try {
    const { code } = await new Deno.Command('sh', {
      args: [
        '-c',
        'exec "$0" run --frozen --cached-only --node-modules-dir=auto ' +
        `--no-prompt ${
          flags.join(' ')
        } tests/fixtures/log-child.ts file > "$1"`,
        Deno.execPath(),
        path,
      ],
      stdin: 'null',
      stderr: 'null',
    }).output();
    assertEquals(code, 0);
    assertEquals(
      lines(await Deno.readTextFile(path)).map((r) => r.payload),
      numbers(500),
    );
  } finally {
    await Deno.remove(path);
  }
});
