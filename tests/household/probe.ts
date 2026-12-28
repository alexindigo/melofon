// The independent stall probe, in its own process. It asks the server and an
// idle control server the same small question, so that a stall of the busy host
// is told apart from a server which stopped answering. One JSON line a second.
import { judgeProbe } from './checks.ts';
import { createBusyWatchdog, readCpuStat } from './busy.ts';

const [target, controlPort, limit, statePath] = Deno.args;
const control = `http://127.0.0.1:${controlPort}/`;
let server = Date.now(), neighbor = Date.now();
let expected = Date.now();
let stalledMs = 0;
let maxNoAnswerMs = 0;
const watchdog = createBusyWatchdog();
const frequency = await new Deno.Command('getconf', {
  args: ['CLK_TCK'],
  stdout: 'piped',
  stderr: 'piped',
}).output();
const ticksPerSecond = Number(
  new TextDecoder().decode(frequency.stdout).trim(),
);
if (
  !frequency.success || !Number.isFinite(ticksPerSecond) || ticksPerSecond <= 0
) {
  throw new Error('Cannot determine Linux CPU tick frequency');
}
const writeFlag = Deno.env.get('SLOW_FLAG');
const writeMarker = Deno.env.get('SLOW_HELD');

async function nativeWriteHeld() {
  if (!writeFlag || !writeMarker) return false;
  const exists = (path: string) =>
    Deno.stat(path).then(() => true, () => false);
  return (await Promise.all([exists(writeFlag), exists(writeMarker)])).every(
    Boolean,
  );
}

async function cpuSample(atMs: number, hostHealthy: boolean) {
  const state: { pid: number | null; quiet: boolean; restarting: boolean } =
    statePath
      ? JSON.parse(await Deno.readTextFile(statePath))
      : { pid: null, quiet: false, restarting: true };
  let cpu;
  if (state.pid !== null) {
    try {
      cpu = readCpuStat(await Deno.readTextFile(`/proc/${state.pid}/stat`));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  const writeHeld = await nativeWriteHeld();
  const result = watchdog.observe({
    atMs,
    pid: state.pid ?? 0,
    started: cpu?.started ?? 0,
    ticks: cpu?.ticks ?? 0,
    ticksPerSecond,
    quiet: state.quiet,
    writeHeld,
    restarting: state.restarting || !cpu,
    serverSilentMs: atMs - server,
    hostHealthy,
  });
  return {
    ...result,
    pid: state.pid,
    quiet: state.quiet,
    writeHeld,
    restarting: state.restarting,
  };
}

function ask(url: string, answered: () => void) {
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      answered();
    } catch {
      /* counted as silence */
    } finally {
      busy = false;
    }
  };
}
const askServer = ask(`${target}/_/health`, () => server = Date.now());
const askControl = ask(control, () => neighbor = Date.now());
let healthySilence = 0;
let previous = Date.now();

let sampling = false;
async function sample() {
  if (sampling) return;
  sampling = true;
  try {
    const now = Date.now();
    maxNoAnswerMs = Math.max(maxNoAnswerMs, now - server);
    const lateMs = now - expected;
    expected = now + 250;
    void askServer();
    void askControl();
    const verdict = judgeProbe({
      serverSilentMs: healthySilence,
      controlSilentMs: now - neighbor,
      lateMs,
    }, Number(limit));
    // Only silence during a healthy host accuses the server.
    if (now - server < 1000) healthySilence = 0;
    else if (verdict !== 'host-stall') healthySilence += now - previous;
    if (verdict === 'host-stall') stalledMs += now - previous;
    previous = now;
    const cpu = await cpuSample(now, verdict !== 'host-stall');
    if (
      now % 1000 < 250 || verdict === 'frozen' || healthySilence > 3000 ||
      cpu.alarms.length
    ) {
      console.log(JSON.stringify({
        atMs: now,
        verdict,
        silentMs: healthySilence,
        stalledMs,
        maxNoAnswerMs,
        ...cpu,
      }));
    }
  } catch (error) {
    console.log(
      JSON.stringify({ atMs: Date.now(), watchdogError: String(error) }),
    );
  } finally {
    sampling = false;
  }
}
setInterval(() => void sample(), 250);
