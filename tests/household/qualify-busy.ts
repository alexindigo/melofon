// Manual real-process fault proof. Never a test-suite, CI or hook entry.
import { assert, assertEquals } from '@std/assert';
import { abortable } from '../../src/net-address.ts';
import { withinRunningTime } from '../helpers/http.ts';
import { reservePorts } from '../helpers/ports.ts';

const directory = Deno.args.find((arg) => arg.startsWith('--out='))?.slice(6) ??
  `/app/.test-tmp/household-busy-qualification-${Date.now()}`;

function bounded<T>(work: Promise<T>) {
  return withinRunningTime(55_000, (signal) => abortable(work, signal));
}

async function ready(origin: string) {
  while (true) {
    try {
      const response = await fetch(origin, {
        signal: AbortSignal.timeout(1000),
      });
      await response.body?.cancel();
      if (response.ok) return;
    } catch { /* The owned process is still starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function qualify(mode: 'worker' | 'main') {
  const out = `${directory}/${mode}`;
  await Deno.mkdir(out, { recursive: true });
  using ports = reservePorts(2);
  const [port, control] = ports.ports;
  ports.release();
  const children: Deno.ChildProcess[] = [];
  const outputs: Promise<void>[] = [];
  const files: Deno.FsFile[] = [];
  function spawn(script: string, args: string[]) {
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        'run',
        '--allow-all',
        '--cached-only',
        `/app/tests/household/${script}`,
        ...args,
      ],
      stdout: 'piped',
      stderr: 'piped',
    }).spawn();
    children.push(child);
    return child;
  }
  async function keep(stream: ReadableStream<Uint8Array>, name: string) {
    const file = await Deno.open(`${out}/${name}`, {
      create: true,
      write: true,
      truncate: true,
    });
    files.push(file);
    for await (const bytes of stream) await file.write(bytes);
  }
  const samples: Record<string, unknown>[] = [];
  try {
    const target = spawn('busy-fault.ts', [String(port), mode]);
    const neighbor = spawn('control.ts', [String(control), `${out}/flush`]);
    outputs.push(
      keep(target.stdout, 'target.log'),
      keep(target.stderr, 'target-error.log'),
    );
    outputs.push(
      keep(neighbor.stdout, 'control.log'),
      keep(neighbor.stderr, 'control-error.log'),
    );
    const origin = `http://127.0.0.1:${port}`;
    await bounded(
      Promise.all([ready(origin), ready(`http://127.0.0.1:${control}`)]),
    );
    const state = `${out}/probe-state.json`;
    await Deno.writeTextFile(
      state,
      JSON.stringify({
        pid: target.pid,
        quiet: true,
        restarting: false,
      }),
    );
    const probe = spawn('probe.ts', [origin, String(control), '60000', state]);
    outputs.push(keep(probe.stderr, 'probe-error.log'));
    const observed = Promise.withResolvers<void>();
    const baseline = Promise.withResolvers<void>();
    const expected = mode === 'worker'
      ? 'busy-loop'
      : 'unanswered-without-write-hold';
    const trace = await Deno.open(`${out}/probe.jsonl`, {
      create: true,
      write: true,
      truncate: true,
    });
    files.push(trace);
    const read = async () => {
      let rest = '';
      for await (
        const text of probe.stdout.pipeThrough(new TextDecoderStream())
      ) {
        await trace.write(new TextEncoder().encode(text));
        const lines = (rest + text).split('\n');
        rest = lines.pop()!;
        for (const line of lines) {
          const sample = JSON.parse(line);
          assert(!sample.watchdogError, sample.watchdogError);
          samples.push(sample);
          if (sample.cpuPercent !== null && sample.silentMs < 1000) {
            baseline.resolve();
          }
          if (sample.alarms?.includes(expected)) observed.resolve();
        }
      }
    };
    const reading = read();
    outputs.push(reading);
    await bounded(Promise.race([
      baseline.promise,
      reading.then(() => {
        throw Error('probe exited');
      }),
    ]));
    const reply = await fetch(`${origin}/fault`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    });
    await reply.body?.cancel();
    await bounded(Promise.race([
      observed.promise,
      reading.then(() => {
        throw Error('probe exited');
      }),
    ]));
    const alarms = samples.flatMap((sample) => sample.alarms as string[]);
    assert(alarms.includes(expected));
    assertEquals(
      alarms.includes(
        mode === 'worker' ? 'unanswered-without-write-hold' : 'busy-loop',
      ),
      false,
    );
    const result = {
      mode,
      expected,
      alarms,
      samples: samples.length,
      maxCpuPercent: Math.max(
        ...samples.map((row) => Number(row.cpuPercent ?? 0)),
      ),
      longestBusyMs: Math.max(...samples.map((row) => Number(row.busyMs ?? 0))),
      longestNoAnswerMs: Math.max(
        ...samples.map((row) => Number(row.noAnswerMs ?? 0)),
      ),
    };
    await Deno.writeTextFile(
      `${out}/result.json`,
      JSON.stringify(result, null, 2) + '\n',
    );
    return result;
  } finally {
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch { /* Already exited. */ }
    }
    await Promise.all(children.map((child) => child.status));
    await Promise.all(outputs);
    for (const file of files) file.close();
  }
}

await Deno.mkdir(directory, { recursive: true });
const results = [await qualify('worker'), await qualify('main')];
await Deno.writeTextFile(
  `${directory}/summary.json`,
  JSON.stringify({ qualified: true, results }, null, 2) + '\n',
);
console.log('BUSY_WATCHDOG_QUALIFIED ' + JSON.stringify(results));
