// A household using Melofon for hours, from one printed seed. Run by hand with
// `tests/household/run`; neither the test suite nor CI starts it.
import {
  comparable,
  createHolds,
  createRandom,
  createStandstills,
  diskExplains,
  entryCanRepeat,
  type Intent,
  persistentLosses,
  playerConditions,
  type PlayerFacts,
  type PositionCounts,
  processGrowth,
  RADIO_CODE,
  readTogether,
  type ResourceSample,
  restartLosses,
  type Saved,
  savedEntries,
  songCode,
  songPersonalFacts,
  type SpeakerFacts,
} from './checks.ts';
import type { SpeakerMode } from './world.ts';
import { createHouseholdBrowsers } from './browsers.ts';
import {
  episodeCode,
  episodeFixtures,
  markedMediaCode,
  markedPcm,
} from './fixtures.ts';
import { createHouseholdPodcasts } from './podcasts.ts';
import { podcastLosses } from './podcast-checks.ts';
import {
  createPlaceWatch,
  type PlaceReading,
  placeSetupFault,
} from './place-watch.ts';
import { createFaultCheck, publishJson } from './place-fault.ts';
import {
  ActionFailure,
  actionProblem,
  expectedRefusal,
  ownTimeout,
  restartReadFailure,
  sessionKey,
} from './lifecycle.ts';

function option(name: string, fallback: string) {
  const prefix = `--${name}=`;
  return Deno.args.find((arg) => arg.startsWith(prefix))?.slice(
    prefix.length,
  ) ?? fallback;
}
const seed = Number(option('seed', String(Date.now() % 1_000_000)));
const minutes = Number(option('minutes', '10'));
const restartEvery = Number(option('restart-minutes', '20'));
const quietEvery = Number(option('quiet-minutes', '5'));
const freezeMs = Number(option('freeze-seconds', '30')) * 1000;
const appRoot = option('app', '/app');
const legacyRoot = option('upgrade-from', '');
let currentRoot = legacyRoot || appRoot;
const qualify = Deno.args.includes('--qualify');
const withPodcasts = Deno.args.includes('--podcasts');
const setupFault = placeSetupFault(Deno.args);
if (setupFault) throw new Error(setupFault);
const placeWatch = Deno.args.includes('--place')
  ? createPlaceWatch()
  : undefined;
const placeFault = option('place-fault', '');
let faultCheck: ReturnType<typeof createFaultCheck> | undefined;
let placeTimer: ReturnType<typeof setInterval> | undefined,
  placePending: Promise<void> | undefined;
let placeWrites = 0, placeVersion = 0;
const consumeCounts = { comparisons: 0, skipped: 0, mixed: 0 };
let friendKey = '';
const only = option('only', '').split(',').filter(Boolean);
const directory = option(
  'out',
  `/app/.test-tmp/household/seed-${seed}-${Date.now()}`,
);
const speakerCount = 4;
const songCount = 24;
const [port, controlPort, worldPort, inspectPort] = [8000, 8001, 8002, 9229];
const base = `http://127.0.0.1:${port}`;
const world = `http://melofon.home:${worldPort}`;
const random = createRandom(seed);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

await Deno.mkdir(`${directory}/data`, { recursive: true });
await Deno.mkdir(`${directory}/music`, { recursive: true });
const trace = await Deno.open(`${directory}/trace.jsonl`, {
  create: true,
  append: true,
});
function write(kind: string, facts: Record<string, unknown> = {}) {
  if (kind === 'podcast-browser-start') {
    placeWatch?.action({
      person: 'admin',
      episode: String(facts.episode),
      kind: 'browser',
    });
  }
  if (kind === 'podcast-browser-alone-checked') {
    placeWatch?.action({ person: 'admin', kind: 'unknown' });
  }
  const line = JSON.stringify({ at: new Date().toISOString(), kind, ...facts });
  const started = Date.now();
  trace.writeSync(new TextEncoder().encode(line + '\n'));
  slowestWriteMs = Math.max(slowestWriteMs, Date.now() - started);
}
const standstills = createStandstills();
/** The driver's own disk, as it sees it: its trace, written synchronously. */
let slowestWriteMs = 0;
let driverTimeouts = 0;
/** The driver runs again: name the time during which it did not. */
function awake() {
  const now = Date.now(), gap = standstills.seen(now);
  const ownWriteMs = slowestWriteMs;
  slowestWriteMs = 0;
  if (gap) {
    write('driver-standstill', {
      ...gap,
      lastedMs: gap.to - gap.from,
      ownWriteMs,
    });
  }
  return now;
}
/** Whether only the driver was late. Then it says so, and accuses nobody. */
function stoodStill(
  error: unknown,
  started: number,
  limitMs: number,
  during: string,
) {
  const tookMs = awake() - started;
  const stoodStillMs = standstills.across(
    started + limitMs,
    started,
    started + tookMs,
  );
  if (!ownTimeout(error, tookMs, stoodStillMs, limitMs)) return false;
  driverTimeouts++;
  write('driver-stood-still', { during, tookMs, stoodStillMs });
  return true;
}
const ownFailure = (error: unknown) =>
  error instanceof ActionFailure && error.code === 'driver_stood_still';
setInterval(awake, 250);
const problems = new Map<string, number>();
let serious: string | undefined;
function problem(name: string, facts: Record<string, unknown> = {}) {
  const key = name.replace(/:.*/, '');
  problems.set(key, (problems.get(key) ?? 0) + 1);
  write('problem', { name, ...facts });
  console.log(
    `PROBLEM ${new Date().toISOString()} ${name} ${
      JSON.stringify(facts).slice(0, 600)
    }`,
  );
  if (
    !qualify &&
    /^(server-crash|freeze|shutdown-hangs|restart-fails|restart-loses|data-loss|silent|position-stuck|busy-loop|unanswered-without-write-hold)/
      .test(name)
  ) {
    serious ??= name;
    Deno.writeTextFileSync(
      `${directory}/serious.json`,
      JSON.stringify({ name, facts }),
    );
  }
}
console.log(`household session seed=${seed} minutes=${minutes} ${directory}`);

// --- Library -------------------------------------------------------------
async function execute(program: string, args: string[], stdin?: Uint8Array) {
  const child = new Deno.Command(program, {
    args,
    stdin: stdin ? 'piped' : 'null',
    stdout: 'null',
    stderr: 'piped',
  }).spawn();
  if (stdin) {
    const writer = child.stdin.getWriter();
    await writer.write(stdin).catch(() => {});
    await writer.close().catch(() => {});
  }
  const output = await child.output();
  if (!output.success) {
    throw new Error(new TextDecoder().decode(output.stderr));
  }
}
async function addSong(song: number, seconds: number) {
  const album = Math.ceil(song / 6);
  const folder = `${directory}/music/Artist ${album}/Album ${album}`;
  await Deno.mkdir(folder, { recursive: true });
  const name = `Song ${String(song).padStart(2, '0')}`;
  const pcm = new Int16Array(seconds * 44100 * 2);
  for (let i = 0; i < pcm.length; i += 2) {
    pcm[i] = songCode(song);
    pcm[i + 1] = Math.floor(i / 88200);
  }
  await execute('ffmpeg', [
    ...'-v error -y -f s16le -ar 44100 -ac 2 -i pipe:0 -c:a flac'.split(' '),
    ...[
      `title=${name}`,
      `artist=Artist ${album}`,
      `album=Album ${album}`,
      `track=${song}`,
    ].flatMap((tag) => ['-metadata', tag]),
    `${folder}/${name}.flac`,
  ], new Uint8Array(pcm.buffer));
}
for (let song = 1; song <= songCount; song++) {
  await addSong(
    song,
    song <= 2
      ? 12
      : song === 6
      ? 240
      : random.pick([4, 7, 12, 20, 31, 45, 62, 90, 125, 190, 240]),
  );
}
await Deno.mkdir(`${directory}/episodes`, { recursive: true });
for (const { number, seconds } of episodeFixtures) {
  await execute('ffmpeg', [
    ...'-v error -y -f s16le -ar 44100 -ac 2 -i pipe:0 -c:a flac'.split(' '),
    '-metadata',
    `title=Episode ${number}`,
    `${directory}/episodes/episode-${number}.flac`,
  ], markedPcm(episodeCode(number), seconds));
}

// --- Processes -----------------------------------------------------------
const children = new Set<Deno.ChildProcess>();
function own(script: string, args: string[], stdout: 'piped' | 'inherit') {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--cached-only',
      '--allow-all',
      `/app/tests/household/${script}`,
      ...args,
    ],
    stdin: 'null',
    stdout,
    stderr: 'inherit',
  }).spawn();
  children.add(child);
  return child;
}
async function lines(
  stream: ReadableStream<Uint8Array>,
  each: (line: string) => void,
) {
  let rest = '';
  for await (const text of stream.pipeThrough(new TextDecoderStream())) {
    const parts = (rest + text).split('\n');
    rest = parts.pop()!;
    parts.forEach(each);
  }
}
own('control.ts', [String(controlPort), `${directory}/flush`], 'inherit');
own('world.ts', [
  String(speakerCount),
  String(worldPort),
  `${directory}/episodes`,
], 'inherit');

const serverLog = await Deno.open(`${directory}/server.log`, {
  create: true,
  append: true,
});
let server: Deno.ChildProcess | undefined;
let run = 0;
let serverReady = false;
let quietProbe = false;
const probeStatePath = `${directory}/probe-state.json`;
let publishedProbeState = '';
function publishProbeState() {
  const value = JSON.stringify({
    pid: server?.pid ?? null,
    restarting: restarting || !serverReady,
    quiet: quietProbe,
  });
  if (value === publishedProbeState) return;
  Deno.writeTextFileSync(`${probeStatePath}.new`, value);
  Deno.renameSync(`${probeStatePath}.new`, probeStatePath);
  publishedProbeState = value;
}
let expectExit = false;
let ended: Promise<void> = Promise.resolve();
function startServer() {
  const inherited = [
    'HOME',
    'PATH',
    'DENO_DIR',
    'TMPDIR',
    'MELOFON_RAOP_LIB',
    'LD_PRELOAD',
    'SLOW_FLAG',
    'SLOW_HELD',
  ];
  const env: Record<string, string> = {
    MELOFON_DATA: `${directory}/data`,
    MELOFON_USER: 'admin',
    MELOFON_PASSWORD: 'household-password',
    MELOFON_SECRET: 'household-secret',
    MELOFON_LISTEN: `0.0.0.0:${port}`,
    MELOFON_BASE_URL: 'http://melofon.home',
    MELOFON_LISTEN_owntone: '8010,8011',
    MELOFON_AIRPLAY_MDNS: 'off',
    NO_COLOR: '1',
  };
  for (const name of inherited) {
    const value = Deno.env.get(name);
    if (value !== undefined) env[name] ??= value;
  }
  env.HOUSEHOLD_APP_ROOT = currentRoot;
  env.HOUSEHOLD_SCAN_GATE = `${directory}/scan-hold`;
  env.HOUSEHOLD_PLACE_FAULT = `${directory}/place-fault`;
  if (currentRoot !== '/app') {
    env.MELOFON_RAOP_LIB = '/app/helper/raop/libmelofon_raop.so';
  }
  // The flags of `deno task start`, plus the inspector and the counters.
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      ...['net', 'env', 'read', 'write', 'ffi', 'sys'].map((name) =>
        `--allow-${name}`
      ),
      '--cached-only',
      '--frozen',
      `--config=${currentRoot}/deno.json`,
      '--node-modules-dir=manual',
      `--inspect=127.0.0.1:${inspectPort}`,
      '--v8-flags=--expose-gc',
      '--preload=/app/tests/household/preload.ts',
      '/app/tests/household/server.ts',
    ],
    cwd: currentRoot,
    clearEnv: true,
    env,
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  server = child;
  run++;
  write('server-start', { pid: child.pid, run });
  serverReady = false;
  quietProbe = false;
  publishProbeState();
  expectExit = false;
  const keep = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) await serverLog.write(chunk);
  };
  ended = Promise.all([keep(child.stdout), keep(child.stderr), child.status])
    .then(([, , status]) => {
      write('server-exit', { code: status.code, signal: status.signal });
      if (server === child) server = undefined;
      publishProbeState();
      if (!expectExit) {
        problem('server-crash', { code: status.code, signal: status.signal });
      } else if (status.code !== 0 && status.signal !== 'SIGKILL') {
        problem('server-crash-during-shutdown', {
          code: status.code,
          signal: status.signal,
        });
      }
    });
}
async function ready(limitMs = 90_000) {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    try {
      const response = await fetch(`${base}/_/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if ((await response.json()).ok) {
        serverReady = true;
        publishProbeState();
        return true;
      }
    } catch { /* not listening yet */ }
    await sleep(100);
  }
  return false;
}

async function scanFinished() {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const { scan } = await api<Json>('GET', '/admin/scans/current');
    if (!scan.isScanning) return;
    await sleep(100);
  }
  throw new Error('The startup scan did not finish');
}

// --- API -----------------------------------------------------------------
let key = '';
let restarting = false;
let restartVersion = 0;
async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  if (method !== 'GET') {
    placeWrites++;
    placeVersion++;
  }
  const started = Date.now();
  const stalled = probe.stalledMs;
  const restartAtRead = restartVersion;
  try {
    const response = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: {
        origin: base,
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    // The answer may have been here long before the driver could read it.
    const ended = awake();
    const took = ended - started - (probe.stalledMs - stalled) -
      standstills.within(started, ended);
    if (method !== 'GET') {
      write('command', { method, path, body, status: response.status, took });
      const match = /^\/players\/([^/]+)\/(.+)$/.exec(path);
      if (response.ok && match) {
        const [, player, command] = match;
        const input = body as Json;
        const kind = command === 'pause'
          ? 'pause'
          : command === 'play'
          ? (input?.entryId ? 'start' : 'resume')
          : command === 'next' || command === 'previous' ||
              (command === 'queue/items' && input?.startPlaying)
          ? 'start'
          : command === 'seek' || command === 'restart'
          ? 'reset'
          : 'unknown';
        placeWatch?.action({ person: 'admin', player, kind });
      }
    }
    if (took > 15_000) {
      await stalling;
      const shared = diskStalls.some(({ to }) => to > started);
      problem(shared ? 'disk-slow-answer' : 'slow-answer', {
        method,
        path,
        took,
      });
    }
    if (!response.ok) {
      const code = text.match(/"code":"(\w+)"/)?.[1] ?? '';
      const expected = expectedRefusal(response.status, code);
      if (!expected) {
        problem('http-error', {
          method,
          path,
          body,
          status: response.status,
          text: text.slice(0, 300),
        });
      }
      throw new ActionFailure(response.status, code, !expected);
    }
    return text ? JSON.parse(text) : {} as T;
  } catch (error) {
    const classified = restartReadFailure(
      error,
      method === 'GET' &&
        (restarting || restartAtRead !== restartVersion),
    );
    if (classified !== error) throw classified;
    if (stoodStill(error, started, 60_000, `${method} ${path}`)) {
      throw new ActionFailure(0, 'driver_stood_still', true, error);
    }
    if (!(error instanceof ActionFailure) && !restarting && server) {
      problem('no-answer', {
        method,
        path,
        body,
        took: Date.now() - started,
        error: String(error).slice(0, 200),
      });
      throw new ActionFailure(0, 'no_answer', true, error);
    }
    throw error;
  } finally {
    if (method !== 'GET') {
      placeWrites--;
      placeVersion++;
    }
  }
}
async function attempt(work: () => Promise<unknown>) {
  try {
    await work();
    return true;
  } catch (error) {
    if (actionProblem(error)) {
      problem('action-failed', { error: String(error) });
    }
    write('attempt-failed', {
      error: String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return false;
  }
}

// deno-lint-ignore no-explicit-any
type Json = any;
function codeOf(item: Json): number {
  return markedMediaCode(item) ?? RADIO_CODE;
}
async function details(id: string): Promise<Json> {
  return (await api<Json>('GET', `/players/${id}`)).player;
}
async function queue(id: string): Promise<Json> {
  return await api<Json>('GET', `/players/${id}/queue?view=all&limit=500`);
}
async function saved(id: string): Promise<Saved> {
  const { player, page, isMixed } = await readTogether<Json, Json>(
    async () => [await details(id), await queue(id)],
  );
  return {
    id,
    isMixed,
    ...savedEntries(page.items),
    current: player.current?.entryId ?? null,
    positionMs: player.capabilities.isLive ? null : player.positionMs,
    repeat: player.repeat,
    isShuffleEnabled: player.isShuffleEnabled,
    isConsumeEnabled: player.isConsumeEnabled,
    crossfadeMs: player.crossfadeMs,
    volume: player.volume,
    speakers: player.speakers.map(({ id }: Json) => id).sort(),
  };
}
async function personal() {
  const playlists = (await api<Json>('GET', '/playlists?limit=200')).playlists;
  const lists = [];
  for (const row of playlists) {
    const list = await api<Json>('GET', `/playlists/${row.id}`);
    const entries = await api<Json>(
      'GET',
      `/playlists/${row.id}/songs?limit=500`,
    );
    lists.push({
      id: row.id,
      name: list.playlist.name,
      songs: entries.songs.map((song: Json) => song.id),
    });
  }
  const items = (await api<Json>('GET', '/songs?limit=200')).songs;
  return {
    playlists: lists.sort((a, b) => a.id.localeCompare(b.id)),
    ...songPersonalFacts(items),
  };
}

// --- Stall probe ---------------------------------------------------------
const probe = { stalledMs: 0, atMs: Date.now() };
const cpuWatch = {
  samples: 0,
  quietSamples: 0,
  maxPercent: 0,
  maxQuietPercent: 0,
  longestBusyMs: 0,
  alarms: [] as string[],
};
let handlingFreeze: Promise<void> | undefined;
let stalling: Promise<void> | undefined;
const diskStalls: { from: number; to: number }[] = [];
/** Setup is over: from here on every silence of the server counts. */
let playing = false;
publishProbeState();
void lines(
  own(
    'probe.ts',
    [base, String(controlPort), String(freezeMs), probeStatePath],
    'piped',
  )
    .stdout,
  (line) => {
    const sample = JSON.parse(line);
    if (sample.watchdogError) {
      problem('driver-cpu-monitor-error', sample);
      return;
    }
    Object.assign(probe, sample);
    write('probe', sample);
    if (typeof sample.cpuPercent === 'number') {
      cpuWatch.samples++;
      cpuWatch.maxPercent = Math.max(cpuWatch.maxPercent, sample.cpuPercent);
      if (sample.quiet && !sample.writeHeld && !sample.restarting) {
        cpuWatch.quietSamples++;
        cpuWatch.maxQuietPercent = Math.max(
          cpuWatch.maxQuietPercent,
          sample.cpuPercent,
        );
      }
      cpuWatch.longestBusyMs = Math.max(cpuWatch.longestBusyMs, sample.busyMs);
    }
    for (const alarm of sample.alarms ?? []) {
      if (server?.pid !== sample.pid || restarting) continue;
      cpuWatch.alarms.push(alarm);
      problem(alarm, sample);
    }
    if (sample.silentMs > 3000 && server && !restarting && playing) {
      stalling ??= stall().finally(() => stalling = undefined);
    }
    if (sample.verdict === 'frozen' && server && !restarting) {
      handlingFreeze ??= freeze(sample).finally(() => {
        handlingFreeze = undefined;
      });
    }
  },
);

async function threads(pid: number) {
  const rows: Record<string, unknown>[] = [];
  for await (const task of Deno.readDir(`/proc/${pid}/task`)) {
    const at = `/proc/${pid}/task/${task.name}`;
    try {
      const stat = await Deno.readTextFile(`${at}/stat`);
      const end = stat.lastIndexOf(')');
      const fields = stat.slice(end + 2).split(' ');
      rows.push({
        tid: task.name,
        name: stat.slice(stat.indexOf('(') + 1, end),
        state: fields[0],
        ticks: Number(fields[11]) + Number(fields[12]),
        wchan: await Deno.readTextFile(`${at}/wchan`).catch(() => ''),
        syscall: await Deno.readTextFile(`${at}/syscall`).catch(() => ''),
      });
    } catch { /* the thread ended */ }
  }
  return rows;
}
async function inspector() {
  const list = await fetch(`http://127.0.0.1:${inspectPort}/json`, {
    signal: AbortSignal.timeout(5000),
  });
  const ws = new WebSocket((await list.json())[0].webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  return {
    ws,
    send(method: string, params: unknown = {}) {
      ws.send(JSON.stringify({ id: ++id, method, params }));
    },
  };
}
/** JavaScript stacks of a busy or idle main thread, most recent call first. */
async function stacks(samples = 5) {
  const { ws, send } = await inspector();
  const found: string[][] = [];
  const done = Promise.withResolvers<void>();
  ws.onmessage = ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method !== 'Debugger.paused') return;
    const frame = (f: Json) =>
      `${f.functionName || '(anonymous)'} ${
        f.url.replace(`file://${appRoot}/`, '')
      }:${(f.location?.lineNumber ?? f.lineNumber) + 1}`;
    const frames = params.callFrames.map(frame);
    for (let a = params.asyncStackTrace; a; a = a.parent) {
      frames.push(`-- async ${a.description}`, ...a.callFrames.map(frame));
    }
    found.push(frames);
    if (found.length === samples) return done.resolve();
    send('Debugger.resume');
    setTimeout(() => send('Debugger.pause'), 200);
  };
  send('Debugger.enable');
  send('Debugger.setAsyncCallStackDepth', { maxDepth: 8 });
  send('Debugger.pause');
  await Promise.race([done.promise, sleep(10_000)]);
  ws.close();
  return found;
}
/** A stop shorter than a freeze: what every thread was doing, how slow the
 * disk was beside it, and how long it lasted. The server keeps running. */
async function stall() {
  const pid = server!.pid;
  const startedAt = Date.now() - 3000;
  const read = (path: string) => Deno.readTextFile(path).catch(() => '');
  const first = await threads(pid);
  await sleep(1000);
  const second = await threads(pid);
  const active = second.map((row) => ({
    ...row,
    ran: Number((row as Json).ticks) -
      Number(
        (first as Json[]).find(({ tid }) => tid === (row as Json).tid)
          ?.ticks ?? 0,
      ),
  })).filter((row) =>
    row.ran > 0 || (row as Json).tid === String(pid) ||
    (row as Json).state === 'D'
  );
  const js = await Promise.race([
    stacks(2).catch((error) => [[String(error)]]),
    sleep(6000).then(() => [['the main thread runs no JavaScript']]),
  ]);
  const pressure = await read('/proc/pressure/io');
  while (server?.pid === pid && !restarting) {
    try {
      const response = await fetch(`${base}/_/health`, {
        signal: AbortSignal.timeout(60_000),
      });
      await response.body?.cancel();
      break;
    } catch { /* still silent */ }
  }
  const disk = await fetch(`http://127.0.0.1:${controlPort}/disk`)
    .then((r) => r.json()).catch(() => null);
  const lastedMs = Date.now() - startedAt;
  const facts = { lastedMs, disk, pressure, threads: active, stacks: js };
  await Deno.writeTextFile(
    `${directory}/stall-${startedAt}.json`,
    JSON.stringify(facts, null, 1),
  );
  const main = active.find((row) => (row as Json).tid === String(pid));
  const shared = diskExplains(lastedMs, disk?.flushMs ?? 0);
  if (shared) diskStalls.push({ from: startedAt, to: Date.now() });
  problem(shared ? 'disk-stall' : 'stall', {
    lastedMs,
    disk,
    main,
    top: js[0]?.slice(0, 8),
  });
}
async function freeze(sample: Record<string, unknown>) {
  const pid = server!.pid;
  const before = await threads(pid);
  await sleep(2000);
  const after = await threads(pid);
  const cpu = after.map((row) => {
    const old = before.find(({ tid }) => tid === row.tid);
    return {
      ...row,
      cpuPercent: (Number(row.ticks) - Number(old?.ticks ?? 0)) / 2,
    };
  });
  const js = await stacks().catch((error) => [[`no stack: ${error}`]]);
  await Deno.writeTextFile(
    `${directory}/freeze-${Date.now()}.json`,
    JSON.stringify({ sample, threads: cpu, stacks: js }, null, 1),
  );
  problem('freeze', {
    ...sample,
    main: cpu.find((row) => (row as Json).tid === String(pid)),
    top: js[0]?.slice(0, 6),
  });
  // Stacks are safe; only now may the process go.
  await restart('SIGKILL', false);
}

// --- Event client --------------------------------------------------------
/** Keeps its own copy of each player by the events alone, like the WebUI. */
function createMirror() {
  const copies = new Map<string, string>();
  let ws: WebSocket | undefined;
  let stop = false;
  let pending = false;
  let version = 0;
  const shape = (player: Json, page: Json) =>
    JSON.stringify({
      state: player.state,
      current: player.current?.entryId ?? null,
      repeat: player.repeat,
      shuffle: player.isShuffleEnabled,
      volume: player.volume,
      speakers: player.speakers.map(({ id }: Json) => id).sort(),
      entries: page.items.map(({ entryId }: Json) => entryId),
    });
  const read = async (id: string) => shape(await details(id), await queue(id));
  async function refresh() {
    if (pending) return;
    pending = true;
    for (let seen = -1; seen !== version && !stop;) {
      seen = version;
      await attempt(async () => {
        for (const id of players) copies.set(id, await read(id));
      });
    }
    pending = false;
  }
  function connect() {
    if (stop) return;
    const socket = new WebSocket(
      `${base.replace('http', 'ws')}/api/v1/events`,
      {
        headers: { authorization: `Bearer ${key}` },
      },
    );
    ws = socket;
    const changed = () => {
      version++;
      void refresh();
    };
    socket.onopen = changed;
    socket.onmessage = ({ data }) => {
      if (JSON.parse(data).type === 'changed') changed();
    };
    socket.onerror = () => {};
    socket.onclose = () => {
      if (ws === socket && !stop) setTimeout(connect, 500);
    };
  }
  connect();
  return {
    copies,
    read,
    get idle() {
      return !pending && ws?.readyState === WebSocket.OPEN;
    },
    reconnect: () => ws?.close(),
    close() {
      stop = true;
      ws?.close();
    },
  };
}

// --- Setup ---------------------------------------------------------------
const players: string[] = [];
const intents = new Map<string, Intent>();
const changedAt = new Map<string, number>();
const speakers: string[] = [];
const modes: { mode: SpeakerMode; since: number }[] = [];
let albums: string[] = [], songs: string[] = [], station = '', podcast = '';
const touch = (id: string, intent?: Intent) => {
  changedAt.set(id, Date.now());
  if (intent) intents.set(id, intent);
};

startServer();
if (!await ready()) throw new Error('The server never became ready');
async function signIn() {
  key = '';
  key = (await api<Json>('POST', '/session', {
    username: 'admin',
    password: 'household-password',
    use: 'bearer',
  })).key;
}
async function signInFriend() {
  const response = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'friend',
      password: 'household-password',
      use: 'bearer',
    }),
    signal: AbortSignal.timeout(60_000),
  });
  return sessionKey('friend', response.status, await response.text());
}
await signIn();
await scanFinished();
await (await fetch(`${base}/_/libraries`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'Music', path: `${directory}/music` }),
})).body?.cancel();
await attempt(() => api('POST', '/admin/scans', {}));
for (let tries = 0; songs.length < songCount; tries++) {
  if (tries > 300) throw new Error(`Scan found ${songs.length} songs`);
  await sleep(500);
  songs = (await api<Json>('GET', '/songs?limit=200')).songs
    .map(({ id }: Json) => id);
}
albums = (await api<Json>('GET', '/albums?limit=50')).albums
  .map(({ id }: Json) => id);
await scanFinished();
await api('POST', '/playlists', {
  name: 'Household retained order',
  songIds: [songs[2], songs[0], songs[2], songs[1]],
});
await api('PUT', `/songs/${songs[0]}/star`);
await api('PUT', `/songs/${songs[3]}/star`);
await api('POST', '/me/playback', {
  songId: songs[5],
  run: 1,
  sequence: 0,
  state: 'playing',
  positionMs: 0,
});
await api('POST', '/me/playback', {
  songId: songs[5],
  run: 1,
  sequence: 1,
  state: 'stopped',
  positionMs: 240000,
});
const seeded = await personal();
if (seeded.favorites.length !== 2 || seeded.plays[songs[5]] !== 1) {
  throw new Error(`Invalid persistence seed: ${JSON.stringify(seeded)}`);
}
write('persistence-seeded', seeded);
await api('POST', '/admin/users', {
  username: 'friend',
  password: 'household-password',
  role: 'user',
});
if (placeWatch) friendKey = await signInFriend();
for (let index = 0; index < speakerCount; index++) {
  const { speaker } = await api<Json>('POST', '/speakers', {
    protocol: 'airplay',
    address: `127.0.0.${11 + index}`,
    name: `Speaker ${index + 1}`,
  });
  await attempt(() => api('POST', `/speakers/${speaker.id}/adopt`, {}));
  speakers.push(speaker.id);
  modes.push({ mode: 'up', since: 0 });
}
station = (await api<Json>('POST', '/radio-stations', {
  name: 'House Radio',
  streamUrl: `${world}/radio`,
})).radioStation.id;
await attempt(async () => {
  podcast = (await api<Json>('POST', '/podcasts', {
    feedUrl: `${world}/podcast.xml`,
  })).podcast.id;
});
await api('POST', '/players', { name: 'Kitchen' });
players.push(
  ...(await api<Json>('GET', '/players')).players.map(({ id }: Json) => id),
);
let mirror = createMirror();
let browsers: Awaited<ReturnType<typeof createHouseholdBrowsers>> | undefined;
const podcasts = withPodcasts
  ? createHouseholdPodcasts({
    api,
    world,
    channelId: podcast,
    playerId: players[0],
    songs,
    wait: pause,
    restart: (signal = 'SIGTERM') => restart(signal, true),
    touch,
    browsers() {
      if (!browsers) {
        throw new Error('Podcast browser scenario requires Chromium');
      }
      return browsers;
    },
    write,
    async qualifyPlace() {
      if (!placeFault) return;
      await pause(17000);
      const { users } = await api<Json>('GET', '/admin/users');
      const p = await details(players[0]);
      const episode = p.current.episode.id;
      const path = `${directory}/place-fault`;
      const applied = () =>
        Deno.readTextFile(`${path}.applied`).then(JSON.parse, () => null);
      const alarmed = () =>
        untilPlace(
          () => !faultCheck!.missing().length,
          () => `no alarm: ${faultCheck!.missing().join(', ')}`,
        );
      if (placeFault === 'historical') {
        await command(players[0], 'pause', 'quiet');
        await command(players[0], 'next', 'play');
        // Before that the change would pass as the late save of the player.
        await untilPlace(
          () => placeWatch!.wouldReport('admin', episode),
          'the departure was not read',
        );
      }
      const arm = async () => {
        faultCheck = createFaultCheck(placeFault, episode);
        await publishJson(path, {
          mode: placeFault,
          user: users.find((u: Json) => u.username === 'admin').id,
          episode,
          player: players[0],
          key,
          other: users.find((u: Json) => u.username === 'friend').id,
        });
        write('fault-armed', { fault: placeFault, episode });
      };
      if (placeFault === 'again') {
        // First as it should be, which has to stay silent; then a step back.
        for (const fault of [false, true]) {
          await hearAgain(players[0], p);
          if (fault) await arm();
          // Without the comparison, which waits for three seconds.
          await restart('SIGTERM', false);
          write('heard-again-restarted', { fault });
        }
        await untilPlace(applied, 'no save was changed');
        write('fault-applied', { ...await applied(), key: undefined });
        return await alarmed();
      }
      await arm();
      if (placeFault !== 'historical') {
        await command(players[0], 'pause', 'quiet');
      }
      await untilPlace(applied, 'no save was changed');
      write('fault-applied', { ...await applied(), key: undefined });
      await alarmed();
      if (placeFault !== 'historical') {
        await command(players[0], 'play', 'play');
      } else {
        // Return to the existing scenario only after the no-action fault was read.
        await command(players[0], 'play', 'play', {
          entryId: p.current.entryId,
        });
      }
    },
  })
  : undefined;

/** Hears this episode to its end, starts it again and stays for some seconds.
 * The old place has to be there still: a save can come at any of them, and then
 * the episode is heard once more. */
async function hearAgain(player: string, heard: Json) {
  const isPlayed = async () => {
    const path = `/podcast-episodes/${heard.current.episode.id}`;
    return (await api<Json>('GET', path)).episode.progress?.isPlayed === true;
  };
  const { entryId } = heard.current;
  for (let left = 6; left; left--) {
    await command(player, 'play', 'play', { entryId });
    await command(player, 'seek', 'play', {
      positionMs: heard.durationMs - 3000,
    });
    await untilPlace(isPlayed, 'the episode was not heard to its end');
    await command(player, 'play', 'play', { entryId });
    await pause(4000);
    if (await isPlayed()) return;
  }
  throw new Error(`Place qualification ${placeFault}: always saved too soon`);
}
/** Waits while places are read once a second. */
async function untilPlace(
  reached: () => unknown,
  missed: string | (() => string),
) {
  for (let left = 60; !await reached(); left--) {
    if (!left) {
      const why = typeof missed === 'string' ? missed : missed();
      throw new Error(`Place qualification ${placeFault}: ${why}`);
    }
    await pause(500);
  }
}

// --- What people do ------------------------------------------------------
const anyPlayer = () => random.chance(0.7) ? players[0] : players[1];
async function setMode(index: number, mode: SpeakerMode) {
  await (await fetch(`${world}/speakers/${index}/${mode}`)).body?.cancel();
  modes[index] = { mode, since: Date.now() };
  write('speaker', { index, mode });
  for (const id of players) touch(id);
}
async function entry(id: string) {
  const page = await queue(id);
  return { page, item: random.pick<Json>(page.items) };
}
const command = (
  id: string,
  name: string,
  intent: Intent,
  body: unknown = {},
) => api('POST', `/players/${id}/${name}`, body).then(() => touch(id, intent));

const actions = {
  async playAlbum() {
    const id = anyPlayer();
    await api('POST', `/players/${id}/queue/items`, {
      references: [{ kind: 'album', id: random.pick(albums) }],
      clear: random.chance(0.6),
      startPlaying: true,
    });
    touch(id, 'play');
  },
  async addSongs() {
    const id = anyPlayer();
    await api('POST', `/players/${id}/queue/items`, {
      references: Array.from(
        { length: 1 + random.below(5) },
        () => ({ kind: 'song', id: random.pick(songs) }),
      ),
      ...(random.chance(0.4) ? { where: 'next' } : {}),
    });
    touch(id);
  },
  async playRadio() {
    const id = anyPlayer();
    await api('POST', `/players/${id}/queue/items`, {
      references: [{ kind: 'station', id: station }],
      clear: true,
      startPlaying: true,
    });
    touch(id, 'play');
  },
  play: () => command(anyPlayer(), 'play', 'play'),
  pause: () => command(anyPlayer(), 'pause', 'quiet'),
  stop: () => command(anyPlayer(), 'stop', 'quiet'),
  next: () => command(anyPlayer(), 'next', 'unknown'),
  previous: () => command(anyPlayer(), 'previous', 'unknown'),
  async seek() {
    const id = anyPlayer();
    const { durationMs } = await details(id);
    if (!durationMs) return;
    await command(id, 'seek', intents.get(id) ?? 'unknown', {
      // Often close to the end, where the next song is already prepared.
      positionMs: random.chance(0.4)
        ? Math.max(0, durationMs - 1000 - random.below(6000))
        : random.below(durationMs),
    });
  },
  async addSpeaker() {
    const id = anyPlayer();
    await api('PUT', `/players/${id}/speakers/${random.pick(speakers)}`, {});
    for (const player of players) touch(player);
  },
  async removeSpeaker() {
    const id = anyPlayer();
    const member = random.pick<Json>((await details(id)).speakers);
    if (!member) return;
    await api('DELETE', `/players/${id}/speakers/${member.id}`);
    touch(id);
    if (!(await details(id)).speakers.length) touch(id, 'unknown');
  },
  async volume() {
    const id = anyPlayer();
    await api('PUT', `/players/${id}/volume`, { volume: random.below(101) });
  },
  async speakerVolume() {
    await api('PUT', `/speakers/${random.pick(speakers)}/volume`, {
      volume: random.below(101),
    });
  },
  async options() {
    const id = anyPlayer();
    await api(
      'PATCH',
      `/players/${id}`,
      random.pick<Record<string, unknown>>([
        { repeat: 'off' },
        { repeat: 'all' },
        { repeat: 'all' },
        { repeat: 'single' },
        { isShuffleEnabled: true },
        { isShuffleEnabled: false },
        { isConsumeEnabled: random.chance(0.3) },
        { crossfadeMs: 0 },
        { crossfadeMs: 1000 * (1 + random.below(12)) },
      ]),
    );
    touch(id);
  },
  async move() {
    const id = anyPlayer();
    const { page, item } = await entry(id);
    if (!item) return;
    await api('PATCH', `/players/${id}/queue/items/${item.entryId}`, {
      position: random.below(page.items.length),
    });
    touch(id);
  },
  async remove() {
    const id = anyPlayer();
    const { page, item } = await entry(id);
    if (!item) return;
    const last = page.items.length === 1;
    await api('DELETE', `/players/${id}/queue/items/${item.entryId}`);
    touch(id, last ? 'unknown' : undefined);
  },
  async chosenEntry() {
    const id = anyPlayer();
    const { item } = await entry(id);
    if (item) await command(id, 'play', 'play', { entryId: item.entryId });
  },
  async clearNext(id = anyPlayer()) {
    const before = await saved(id);
    await api('DELETE', `/players/${id}/queue?after=current`);
    const after = await saved(id);
    const at = before.entries.indexOf(before.current ?? '');
    const expected = at < 0 ? [] : before.entries.slice(0, at + 1);
    if (
      comparable(consumeCounts, before, after) &&
      JSON.stringify(after.entries) !== JSON.stringify(expected)
    ) {
      problem('data-loss:clear-next', { before, after, expected });
    }
    write('clear-next-checked', { id, before, after, expected });
    touch(id);
  },
  async lateEdit() {
    const id = anyPlayer();
    const current = await details(id);
    if (!current.durationMs || current.durationMs < 7000) return;
    await command(id, 'seek', 'play', {
      positionMs: current.durationMs - 4000,
    });
    await api('POST', `/players/${id}/queue/items`, {
      references: [{ kind: 'song', id: random.pick(songs) }],
      where: 'next',
    });
    touch(id, 'play');
  },
  async browserPeople() {
    if (!browsers) return;
    write('browser-people', { state: await browsers.exercise() });
  },
  async transfer() {
    const [from, to] = random.chance(0.5) ? players : [...players].reverse();
    await api('POST', `/players/${from}/queue/copy/replace`, {
      targetPlayerId: to,
      startPlaying: true,
    });
    touch(to, 'unknown');
  },
  async speakerFault() {
    const index = random.below(speakerCount);
    if (modes[index].mode !== 'up') return;
    await setMode(index, random.pick<SpeakerMode>(['gone', 'hung', 'slow']));
    setTimeout(
      () => void attempt(() => setMode(index, 'up')),
      2000 + random.below(60_000),
    );
  },
  async radioFault() {
    await (await fetch(
      `${world}/radio/set/${random.pick(['dropped', 'stalled'])}`,
    )).body?.cancel();
    setTimeout(
      () => void attempt(() => fetch(`${world}/radio/set/on`)),
      3000 + random.below(30_000),
    );
    for (const id of players) touch(id, 'unknown');
  },
  scan: () => api('POST', '/admin/scans', {}),
  async podcast() {
    if (podcasts) await podcasts.refresh();
    else if (podcast) await api('POST', `/podcasts/${podcast}/refresh`, {});
  },
  async podcastMix() {
    await podcasts?.mix();
  },
  async podcastDownload() {
    if (!podcasts) return;
    const rows = (await podcasts.episodes()).filter((row) => !row.streamUrl);
    if (rows.length) await podcasts.download(random.pick(rows).id);
  },
  async podcastDelete() {
    if (!podcasts) return;
    const rows = (await podcasts.episodes()).filter((row) => row.streamUrl);
    if (rows.length > 1) await podcasts.remove(random.pick(rows).id);
  },
  reconnect() {
    mirror.reconnect();
    return Promise.resolve();
  },
  /** Several taps at once, as an impatient person or two people do. */
  async mash() {
    const taps = Array.from({ length: 3 + random.below(5) }, () =>
      random.pick(
        [
          'next',
          'seek',
          'addSpeaker',
          'removeSpeaker',
          'pause',
          'play',
          'move',
        ] as const,
      ));
    await Promise.all(taps.map((name) => attempt(() => actions[name]())));
    await attempt(() => actions.play());
  },
};
type Action = keyof typeof actions;
const weights: Record<Action, number> = {
  playAlbum: 8,
  addSongs: 6,
  playRadio: 2,
  play: 8,
  pause: 4,
  stop: 1,
  next: 7,
  previous: 3,
  seek: 9,
  addSpeaker: 9,
  removeSpeaker: 5,
  volume: 4,
  speakerVolume: 3,
  options: 6,
  move: 5,
  remove: 4,
  chosenEntry: 4,
  clearNext: 2,
  lateEdit: 4,
  browserPeople: 1,
  transfer: 2,
  speakerFault: 4,
  radioFault: 1,
  scan: 1,
  podcast: 1,
  podcastMix: withPodcasts ? 8 : 0,
  podcastDownload: withPodcasts ? 3 : 0,
  podcastDelete: withPodcasts ? 2 : 0,
  reconnect: 2,
  mash: 3,
};
if (only.length) {
  for (const name of Object.keys(weights) as Action[]) {
    if (!only.includes(name)) weights[name] = 0;
  }
}

// --- Watching ------------------------------------------------------------
async function readPlace(person: string, token: string, id: string) {
  const started = Date.now();
  try {
    const response = await fetch(`${base}/api/v1/podcast-episodes/${id}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new Error(`Place read ${person}: ${response.status}`);
    }
    const { episode } = await response.json();
    return episode.progress ?? { positionMs: 0, isPlayed: false };
  } catch (error) {
    if (stoodStill(error, started, 5000, 'place-read')) {
      throw new ActionFailure(0, 'driver_stood_still', true, error);
    }
    throw error;
  }
}
async function readPlaces(allowRestart = false) {
  if (
    !placeWatch || !key || (restarting && !allowRestart) ||
    !serverReady || !podcasts
  ) {
    return;
  }
  const version = placeVersion;
  const now: PlaceReading = { places: {}, players: [] };
  const rows = await podcasts.episodes();
  for (const [person, token] of [['admin', key], ['friend', friendKey]]) {
    now.places[person] = {};
    for (const row of rows) {
      now.places[person][row.id] = await readPlace(person, token, row.id);
    }
  }
  for (const id of players) {
    const p = await details(id);
    now.players.push({
      id,
      episode: p.current?.kind === 'episode' ? p.current.episode.id : null,
      positionMs: p.positionMs,
      durationMs: p.durationMs,
      state: p.state,
    });
  }
  const ambiguous = placeWrites > 0 || version !== placeVersion;
  write('place-reading', { ...now, ambiguous });
  for (const finding of placeWatch.read(now, ambiguous)) {
    if (faultCheck?.isOwn(finding)) write('fault-alarm', finding);
    else problem(`place-${finding.rule}`, finding);
  }
}
async function pollPlaces(allowRestart = false) {
  if (placePending) return placePending;
  placePending = readPlaces(allowRestart).catch((error) => {
    if (!restarting && !expectExit && serverReady && !ownFailure(error)) {
      problem('driver-place-read', { error: String(error) });
    }
  }).finally(() => placePending = undefined);
  await placePending;
}
const holds = createHolds();
const last = new Map<string, PlayerFacts>();
const positionCounts: PositionCounts = { compared: 0, skippedInOverlap: 0 };
let qualificationFault: 'stuck' | 'jump' | undefined;
let frozenPosition: number | undefined;
let stalledSeen = 0;
let pulseAt = 0;
async function observe() {
  if (restarting || !server) return;
  const heard: Json[] = await (await fetch(`${world}/speakers`)).json();
  const heardAt = Date.now();
  const conditions = new Map<string, number>();
  const facts = new Map<string, SpeakerFacts>(speakers.map((id, index) => [id, {
    healthy: modes[index].mode === 'up' &&
      Date.now() - modes[index].since > 60_000,
    heard: heard[index].heard,
    uncertaintyMs: heard[index].uncertaintyMs,
  }]));
  for (const id of players) {
    const player = await details(id);
    // Compare a speaker only with a player read at about the same time.
    const late = Date.now() - heardAt > 2000;
    const now: PlayerFacts = {
      state: player.state,
      positionMs: player.positionMs,
      durationMs: player.durationMs,
      observedAtMs: Date.now(),
      current: player.current
        ? { entryId: player.current.entryId, code: codeOf(player.current) }
        : null,
      speakers: player.speakers.map((row: Json) => row.id),
      crossfadeMs: player.current?.kind === 'song' ? player.crossfadeMs : 0,
    };
    if (qualify && id === players[0]) {
      if (qualificationFault === 'stuck') {
        now.positionMs = frozenPosition ??= now.positionMs;
      }
      if (qualificationFault === 'jump') {
        now.positionMs = Math.max(
          0,
          (last.get(id)?.positionMs ?? now.positionMs) - 10000,
        );
      }
    }
    const page = await queue(id);
    now.loopsCurrent = entryCanRepeat(
      player.repeat,
      player.isShuffleEnabled,
      page.items.length,
    );
    // Reaching the end of the queue is no failure.
    if (
      now.state === 'stopped' && player.repeat === 'off' &&
      intents.get(id) === 'play'
    ) {
      const at = page.items.findIndex((item: Json) =>
        item.entryId === now.current?.entryId
      );
      if (!page.items.length || at < 0 || at === page.items.length - 1) {
        intents.set(id, 'unknown');
      }
    }
    if (player.isShuffleEnabled && now.state === 'stopped') {
      intents.set(id, 'unknown');
    }
    if (!now.speakers.length || !page.items.length) intents.set(id, 'unknown');
    for (
      const [name, limit] of playerConditions({
        atMs: heardAt,
        intent: intents.get(id) ?? 'unknown',
        settledMs: Date.now() - (changedAt.get(id) ?? 0),
        before: last.get(id) ?? null,
        now,
        speakers: facts,
        crossfading: player.crossfadeMs > 0,
        counts: positionCounts,
      })
    ) {
      if (late && name.includes(':')) continue;
      conditions.set(`${name.split(':')[0]}:player ${id}:${name}`, limit);
    }
    last.set(id, now);
  }
  if (Date.now() - pulseAt > 10_000) {
    pulseAt = Date.now();
    const disk = await fetch(`http://127.0.0.1:${controlPort}/disk`)
      .then((r) => r.json()).catch(() => null);
    write('pulse', {
      disk,
      players: Object.fromEntries(last),
      heard,
      proc: server
        ? await Deno.readTextFile(`/proc/${server.pid}/stat`).catch(() => '')
        : '',
      status: server
        ? await Deno.readTextFile(`/proc/${server.pid}/status`).catch(() => '')
        : '',
      maxNoAnswerMs: (probe as Json).maxNoAnswerMs ?? 0,
    });
  }
  const stalled = probe.stalledMs - stalledSeen;
  stalledSeen = probe.stalledMs;
  for (const name of holds.observe(Date.now(), conditions, stalled)) {
    const id = name.match(/player (\d+)/)![1];
    problem(name, {
      player: last.get(id),
      heard,
      speakers: await api<Json>('GET', '/speakers').then((r) =>
        r.speakers.map((s: Json) => ({
          id: s.id,
          playerId: s.playerId,
          state: s.state,
        }))
      ),
    });
    if (!qualify && !serious) await recover(id, name);
  }
}
/** What a person tries next, to learn how much of the house is lost. */
async function recover(id: string, name: string) {
  const tries: [string, () => Promise<unknown>][] = [
    ['play', () => command(id, 'play', 'play')],
    ['pause and play', async () => {
      await command(id, 'pause', 'quiet');
      await sleep(1000);
      await command(id, 'play', 'play');
    }],
  ];
  for (const [what, run] of tries) {
    await attempt(run);
    await sleep(15_000);
    const player = await details(id).catch(() => null);
    const heard: Json[] = await (await fetch(`${world}/speakers`)).json();
    const audible = player?.state === 'playing' &&
      player.speakers.some((row: Json) => {
        const mark = heard[speakers.indexOf(row.id)].heard;
        return mark && Date.now() - mark.atMs < 3000 &&
          mark.code === codeOf(player.current);
      });
    write('recovery', { name, what, audible });
    if (audible) {
      console.log(`  recovered by ${what}`);
      return;
    }
  }
  console.log('  not recovered by play or pause: restarting the server');
  write('recovery', { name, what: 'restart' });
  await restart('SIGTERM', false);
}

async function compareMirror() {
  // Only a pause in all activity makes one expected answer.
  for (let tries = 0; tries < 20; tries++) {
    await sleep(500);
    if (!mirror.idle) continue;
    const wrong: Record<string, unknown> = {};
    for (const id of players) {
      const [before, copy] = [await mirror.read(id), mirror.copies.get(id)];
      if (before !== copy) wrong[id] = { api: before, events: copy };
    }
    if (!Object.keys(wrong).length) return;
    if (tries === 19) problem('events-disagree', wrong);
  }
}

// --- Restarts ------------------------------------------------------------
async function waitForScanGate(gate: string) {
  for (
    let i = 0;
    !await Deno.stat(`${gate}.entered`).then(() => true, () => false);
    i++
  ) {
    if (i === 300) throw new Error('Startup scan never reached its barrier');
    await sleep(20);
  }
}

async function restart(
  signal: 'SIGTERM' | 'SIGKILL',
  compare: boolean,
  held = false,
) {
  if (restarting) return;
  restartVersion++;
  restarting = true;
  publishProbeState();
  try {
    await performRestart();
  } finally {
    restarting = false;
    publishProbeState();
    stalledSeen = probe.stalledMs;
  }
  async function performRestart() {
    let before: Saved[] = [];
    const retained = compare ? await personal() : null;
    const browserBefore = compare && browsers
      ? await browsers.snapshot()
      : null;
    const podcastBefore = compare && podcasts
      ? await podcasts.snapshot()
      : null;
    const gate = `${directory}/scan-hold`;
    let hidden: { from: string; to: string; id: string } | undefined;
    if (held) {
      const from = `${directory}/music/Artist 1/Album 1/Song 01.flac`;
      const known = (await api<Json>('GET', '/songs?limit=200')).songs;
      hidden = {
        from,
        to: `${directory}/missing-song.flac`,
        id: known.find((song: Json) => song.label.includes('Song 01')).id,
      };
      await Deno.rename(hidden.from, hidden.to);
      await Deno.writeTextFile(gate, 'hold');
      await Deno.remove(`${gate}.entered`).catch(() => {});
    }
    if (compare) {
      // Everything acknowledged a moment ago must survive; a power cut may lose
      // the last second of the position.
      await sleep(3000);
      before = await Promise.all(players.map(saved));
    }
    await placePending;
    await pollPlaces(true);
    placeWatch?.restarting(signal);
    const started = Date.now();
    write('restart', { signal });
    mirror.close();
    expectExit = true;
    const child = server;
    if (child) {
      child.kill(signal);
      const stopped = await Promise.race([
        ended.then(() => true),
        sleep(90_000).then(() => false),
      ]);
      const took = Date.now() - started;
      write('stopped', { signal, took });
      if (!stopped) {
        const js = await stacks().catch((error) => [[String(error)]]);
        problem('shutdown-hangs', {
          took,
          threads: await threads(child.pid).catch(() => []),
          stacks: js.slice(0, 2),
        });
        child.kill('SIGKILL');
        await ended;
      }
    }
    startServer();
    if (!await ready()) {
      problem('restart-fails', { took: Date.now() - started });
      throw new Error('The server did not come back');
    }
    await signIn();
    await pollPlaces(true);
    // Answering HTTP is deliberately not a statement that the first scan finished.
    write('restart-http-ready', {
      root: currentRoot,
      scan: (await api<Json>('GET', '/admin/scans/current')).scan,
    });
    if (held) {
      await waitForScanGate(gate);
      write('held-startup-answers', {
        scan: (await api<Json>('GET', '/admin/scans/current')).scan,
        queue: await saved(players[0]),
      });
      await verifyRestore('first-held-start');
      // Stop again while traversal is held. The fixture releases on SIGTERM;
      // production owns cancellation and cleanup.
      await pollPlaces(true);
      const placeBefore = { ...placeWatch?.counts.restart };
      placeWatch?.restarting('SIGTERM');
      expectExit = true;
      server!.kill('SIGTERM');
      await Promise.race([
        ended,
        sleep(90000).then(() => {
          throw new Error('Held-scan shutdown hung');
        }),
      ]);
      await Deno.remove(`${gate}.entered`);
      startServer();
      if (!await ready()) throw new Error('Second held startup did not answer');
      await signIn();
      await pollPlaces(true);
      write('place-held-restart-checked', {
        before: placeBefore,
        after: placeWatch?.counts.restart,
      });
      await waitForScanGate(gate);
      await verifyRestore('second-held-start');
      await Deno.remove(gate);
      await scanFinished();
      write('missing-published', { queue: await saved(players[0]) });
      if (
        (await api<Json>('GET', '/songs?limit=200')).songs.some((song: Json) =>
          song.id === hidden!.id
        )
      ) {
        problem('driver-scenario-missed', {
          phase: 'missing file was not removed by publication',
        });
      }
      await Deno.rename(hidden!.to, hidden!.from);
      await api('POST', '/admin/scans', {});
    }
    await scanFinished();
    if (
      hidden &&
      !(await api<Json>('GET', '/songs?limit=200')).songs.some((song: Json) =>
        song.id === hidden.id
      )
    ) {
      problem('data-loss:returned-file', { songId: hidden.id });
    }
    async function verifyRestore(phase: string) {
      if (compare) {
        const after = await Promise.all(players.map(saved));
        const lost = restartLosses(
          before,
          after,
          Date.now() - started,
          4000,
          consumeCounts,
        );
        write('restored', {
          phase,
          signal,
          before,
          after,
          took: Date.now() - started,
        });
        if (lost.length) problem('restart-loses', { signal, lost });
        const restored = await personal();
        const lostPersonal = persistentLosses(retained!, restored);
        write('personal-restored', {
          phase,
          before: retained,
          after: restored,
          lost: lostPersonal,
        });
        if (lostPersonal.length) {
          problem('data-loss:personal', { lost: lostPersonal });
        }
        if (podcastBefore && podcasts) {
          const after = await podcasts.snapshot();
          const lost = podcastLosses(podcastBefore, after);
          write('podcasts-restored', {
            phase,
            signal,
            before: podcastBefore,
            after,
            lost,
          });
          if (lost.length) problem('data-loss:podcasts', { lost });
        }
      }
      if (browsers) {
        const state = await browsers.snapshot();
        write('browser-after-restart', { phase, before: browserBefore, state });
        if (browserBefore) {
          const personalLost = browsers.losses(browserBefore, state);
          if (personalLost.length) {
            problem('data-loss:browser-personal', { lost: personalLost });
          }
          for (let i = 0; i < state.length; i++) {
            const oldQueue = browserBefore[i].queue as Json;
            const newQueue = state[i].queue as Json;
            if (
              JSON.stringify(oldQueue.queue?.songIds) !==
                JSON.stringify(newQueue.queue?.songIds)
            ) {
              problem('data-loss:browser-queue', {
                browser: i,
                before: oldQueue,
                after: newQueue,
              });
            }
          }
        }
      }
      if (serious) throw new Error(`Serious household finding: ${serious}`);
    }
    await verifyRestore('scan-complete');
    mirror = createMirror();
    for (const id of players) touch(id);
  }
}

// --- Resources -----------------------------------------------------------
type Resources = Record<string, number>;
const samples: ResourceSample[] = [];
async function counters(): Promise<Resources> {
  const { ws, send } = await inspector();
  const answer = Promise.withResolvers<Resources>();
  ws.onmessage = ({ data }) => {
    const value = JSON.parse(data).result?.result?.value;
    if (value) answer.resolve(JSON.parse(value));
  };
  // Twice: finalizers run between two collections.
  send('Runtime.evaluate', { expression: '__household() && 0' });
  await sleep(1000);
  send('Runtime.evaluate', { expression: '__household()' });
  try {
    return await Promise.race([
      answer.promise,
      sleep(20_000).then(() => {
        throw new Error('No counters');
      }),
    ]);
  } finally {
    ws.close();
  }
}
async function measure() {
  if (!server) return;
  const pid = server.pid, sampleRun = run;
  for (const id of players) await attempt(() => command(id, 'pause', 'quiet'));
  await sleep(25_000); // Idle speaker sessions are held for ten seconds.
  const scan = (await api<Json>('GET', '/admin/scans/current')).scan;
  const browserState = await browsers?.snapshot();
  const localPlaying =
    browserState?.some((row) => row.audio.paused === false) ?? false;
  const downloadBusy = podcasts
    ? (await podcasts.snapshot()).episodes.some((row) =>
      ['queued', 'downloading'].includes(row.status)
    )
    : false;
  quietProbe = !scan.isScanning && !localPlaying && !downloadBusy;
  publishProbeState();
  write('cpu-quiet-window', {
    eligible: quietProbe,
    scan: scan.isScanning,
    localPlaying,
    downloadBusy,
  });
  try {
    await sleep(31_000); // Observe the requested 30-second idle-CPU condition.
  } finally {
    quietProbe = false;
    publishProbeState();
  }
  if (serious) throw new Error(`Serious household finding: ${serious}`);
  await compareMirror();
  if (server?.pid !== pid || run !== sampleRun) {
    write('resources-skipped', {
      reason: 'server changed during measurement',
      pid,
      run: sampleRun,
    });
    return;
  }
  const status = await Deno.readTextFile(`/proc/${pid}/status`);
  const kib = (name: string) =>
    Number(status.match(new RegExp(`${name}:\\s+(\\d+)`))?.[1]);
  const size = (name: string) =>
    Deno.stat(`${directory}/data/${name}`).then((s) => s.size, () => 0);
  const counted = await counters();
  if (server?.pid !== pid || run !== sampleRun) {
    write('resources-skipped', {
      reason: 'server changed during counters',
      pid,
      run: sampleRun,
    });
    return;
  }
  const sample = {
    atMs: Date.now(),
    run: sampleRun,
    pid,
    rssKiB: kib('VmRSS'),
    anonKiB: kib('RssAnon'),
    threads: kib('Threads'),
    files: [...Deno.readDirSync(`/proc/${pid}/fd`)].length,
    dbBytes: await size('melofon.duckdb'),
    walBytes: await size('melofon.duckdb.wal'),
    ...counted,
  };
  samples.push(sample as typeof samples[number]);
  write('resources', sample);
  console.log(`resources ${JSON.stringify(sample)}`);
}

// --- The session ---------------------------------------------------------
await api('PUT', `/players/${players[0]}/speakers/${speakers[0]}`, {});
await api('PUT', `/players/${players[1]}/speakers/${speakers[1]}`, {});
// A house nobody can hear proves nothing: require audio before starting.
await api('POST', `/players/${players[0]}/queue/items`, {
  references: [{ kind: 'album', id: albums[0] }],
  startPlaying: true,
});
touch(players[0], 'play');
for (let tries = 0;; tries++) {
  const [first] = await (await fetch(`${world}/speakers`)).json();
  if (first.heard?.code > 0) break;
  if (tries > 120) throw new Error('No speaker ever heard any audio');
  await sleep(500);
}
// A database which never closed cleanly may not survive a kill. `--fresh` keeps
// that case in the session; otherwise it starts from one clean restart.
if (!Deno.args.includes('--fresh')) await restart('SIGTERM', true);
playing = true;
const startedAt = Date.now();
const until = startedAt + minutes * 60_000;
let nextRestart = restartEvery ? Date.now() + restartEvery * 60_000 : Infinity;
let nextMeasure = Date.now() + Math.min(quietEvery, 2) * 60_000;
let nextMirror = Date.now() + 60_000;
let count = 0;

async function pause(ms: number) {
  const end = Date.now() + ms;
  do {
    if (serious) throw new Error(`Serious household finding: ${serious}`);
    await handlingFreeze;
    if (!server && !restarting) {
      await ended;
      await restart('SIGKILL', false);
    }
    try {
      await observe();
    } catch (error) {
      if (!ownFailure(error)) {
        problem('driver-observation-error', {
          error: String(error),
          stack: error instanceof Error ? error.stack : undefined,
        });
      }
    }
    if (serious) throw new Error(`Serious household finding: ${serious}`);
    await sleep(Math.min(1000, Math.max(0, end - Date.now())));
  } while (Date.now() < end);
}
async function calibration() {
  const all = (await api<Json>('GET', '/songs?limit=200')).songs;
  const long = all.find((song: Json) => /Song 06/.test(song.label));
  await api('POST', `/players/${players[0]}/queue/items`, {
    clear: true,
    startPlaying: true,
    references: [{ kind: 'song', id: long.id }],
  });
  touch(players[0], 'play');
  await pause(7000);
  write('fault-injected', {
    fault: 'receiver playout muted; packets and HTTP still flow',
  });
  await fetch(`${world}/fault/mute/on`);
  await pause(62000);
  await fetch(`${world}/fault/mute/off`);
  write('fault-injected', {
    fault: 'API position held constant while receiver audio advances',
  });
  qualificationFault = 'stuck';
  await pause(47000);
  qualificationFault = undefined;
  await pause(1000);
  write('fault-injected', {
    fault: 'API position jumps backward by ten seconds',
  });
  qualificationFault = 'jump';
  await pause(2000);
  qualificationFault = undefined;
  const jumpsBefore = problems.get('position-jump') ?? 0;
  await api('PATCH', `/players/${players[0]}`, {
    repeat: 'single',
    crossfadeMs: 7000,
  });
  touch(players[0], 'play');
  await pause(7000);
  write('fault-injected', {
    fault: 'API position jumps backward by ten seconds, with crossfade on',
  });
  qualificationFault = 'jump';
  await pause(2000);
  qualificationFault = undefined;
  if ((problems.get('position-jump') ?? 0) <= jumpsBefore) {
    throw new Error('Driver calibration missed the jump with crossfade on');
  }
  const detected = [...problems.keys()];
  const expected = ['silent', 'position-stuck', 'position-jump'];
  if (!expected.every((name) => detected.includes(name))) {
    throw new Error(
      `Driver calibration missed a fault: ${JSON.stringify(detected)}`,
    );
  }
  // A position which stands still is also not the one which is heard.
  const others = new Set(detected).difference(
    new Set([...expected, 'wrong-position']),
  );
  if (others.size) {
    throw new Error(`Driver calibration raised also ${[...others].join(', ')}`);
  }
  write('calibration-passed', { expected, detected });
  await pause(Math.max(0, until - Date.now()));
}

async function scenarioPass() {
  if (legacyRoot) {
    write('upgrade', { from: currentRoot, to: appRoot });
    currentRoot = appRoot;
    await restart('SIGTERM', true);
    write('upgraded', { from: 'v0.5.7', to: currentRoot });
  }
  browsers = await createHouseholdBrowsers(`${directory}/browsers`, songs);
  if (placeWatch) {
    await readPlaces(); // Not polled: a first reading which fails is no setup.
    placeTimer = setInterval(() => void pollPlaces(), 1000);
  }
  write('browser-people', { state: await browsers.exercise() });
  if (podcasts) await podcasts.scenario();
  const id = players[0];
  await api('PATCH', `/players/${id}`, {
    repeat: 'all',
    isConsumeEnabled: false,
    isShuffleEnabled: false,
    crossfadeMs: 0,
  });
  await api('POST', `/players/${id}/queue/items`, {
    clear: true,
    startPlaying: true,
    references: songs.slice(0, 3).map((id) => ({ kind: 'song', id })),
  });
  touch(id, 'play');
  const first = await queue(id);
  const chosen = first.items[1].entryId;
  await command(id, 'play', 'play', { entryId: chosen });
  const selected = await saved(id);
  if (
    comparable(consumeCounts, selected) && (selected.current !== chosen ||
      JSON.stringify(selected.entries) !==
        JSON.stringify(first.items.map((item: Json) => item.entryId)))
  ) {
    problem('data-loss:chosen-entry', { chosen, selected });
  }
  write('chosen-entry-checked', { chosen, selected });
  await actions.clearNext(id);
  await restart('SIGTERM', true, true);
  write('scenario', {
    name: 'missing file returns across a held startup and SIGTERM',
  });

  // Seek can replace a source generation and conceal a natural-advance failure.
  const all = (await api<Json>('GET', '/songs?limit=200')).songs;
  const sequence = ['Song 01', 'Song 02', 'Song 03'].map((label) =>
    all.find((song: Json) => song.label.includes(label)).id
  );
  await api('POST', `/players/${id}/queue/items`, {
    clear: true,
    startPlaying: true,
    references: sequence.map((id) => ({ kind: 'song', id })),
  });
  touch(id, 'play');
  const untilSecond = Date.now() + 90000;
  let boundary: Json;
  while (Date.now() < untilSecond) {
    const player = await details(id);
    if (codeOf(player.current) === songCode(2) && player.positionMs >= 8000) {
      boundary = player;
      break;
    }
    await pause(1000);
  }
  if (!boundary || boundary.positionMs >= 11000) {
    throw new Error(
      'Driver missed the final-four-seconds natural-advance boundary',
    );
  }
  await api('POST', `/players/${id}/queue/items`, {
    references: [{ kind: 'song', id: sequence[2] }],
    where: 'next',
  });
  touch(id, 'play');
  write('scenario', {
    name: 'play-next in final four seconds after natural advance',
    boundary,
  });
  await pause(75000);
  await restart('SIGTERM', true);
}
try {
  if (qualify) await calibration();
  else await scenarioPass();
  while (!qualify && Date.now() < until) {
    const action = random.weighted(weights);
    write('action', { action });
    count++;
    await attempt(() => actions[action]() as Promise<unknown>);
    // Mostly taps close together, sometimes a while of only listening.
    await pause(
      random.chance(0.08)
        ? 15_000 + random.below(60_000)
        : random.chance(0.4)
        ? random.below(600)
        : 1000 + random.below(8000),
    );
    if (Date.now() > nextMirror) {
      await compareMirror();
      nextMirror = Date.now() + 120_000;
    }
    if (Date.now() > nextMeasure) {
      await attempt(measure);
      nextMeasure = Date.now() + quietEvery * 60_000;
      await attempt(() => actions.playAlbum());
    }
    if (Date.now() > nextRestart) {
      await attempt(() => restart('SIGTERM', true, random.chance(0.4)));
      nextRestart = Date.now() + restartEvery * 60_000;
    }
  }
  if (!qualify) await attempt(measure);
} finally {
  restarting = true;
  clearInterval(placeTimer);
  await placePending;
  publishProbeState();
  expectExit = true;
  mirror.close();
  try {
    await browsers?.close();
  } catch (error) {
    problem('driver-browser-close', { error: String(error) });
  }
  try {
    server?.kill('SIGTERM');
  } catch { /* already gone */ }
  await Promise.race([ended, sleep(30_000)]);
  for (const child of [...children, ...(server ? [server] : [])]) {
    try {
      child.kill('SIGKILL');
    } catch { /* already gone */ }
  }
  if (placeWatch && !placeWatch.compared()) {
    problem('place-not-compared', placeWatch.counts);
  }
  const growth = processGrowth(samples);
  const summary = {
    seed,
    minutes: Math.round((Date.now() - startedAt) / 60_000),
    elapsedMs: Date.now() - startedAt,
    requestedMinutes: minutes,
    actions: count,
    hostStalledMs: probe.stalledMs,
    driverStandstills: { ...standstills.summary(), timeouts: driverTimeouts },
    positionReadings: positionCounts,
    problems: Object.fromEntries(problems),
    growthPerHour: growth.length ? growth : 'not measured',
    serious,
    maxNoAnswerMs: (probe as Json).maxNoAnswerMs ?? 0,
    cpuWatch,
    placeWatch: placeWatch?.counts,
    consumeCounts,
    placeWatchDisabled: placeWatch?.disabled,
  };
  write('summary', summary);
  await Deno.writeTextFile(
    `${directory}/summary.json`,
    JSON.stringify(summary, null, 1),
  );
  console.log(`SUMMARY ${JSON.stringify(summary)}`);
}
Deno.exit(qualify ? 0 : problems.size ? 1 : 0);
