// Runs inside the shared dev image. No host runtime or test dependencies.
export function selectFiles(files: string[], changes?: string[]): string[] {
  if (changes === undefined) return files;
  const relevant = changes.filter((path) =>
    !path.endsWith('.md') || path.startsWith('tests/')
  );
  if (relevant.some((path) => !/^tests\/[^/]+\.ts$/.test(path))) return files;
  return files.filter((path) => relevant.includes(path));
}

export function shardFiles(
  files: string[],
  count: number,
  timings: Record<string, number> = {},
): string[][] {
  const shards: string[][] = Array.from({ length: count }, () => []);
  const measured = Object.values(timings).filter((time) =>
    time > 0 && Number.isFinite(time)
  );
  const fallback = measured.length
    ? measured.reduce((a, b) => a + b, 0) / measured.length
    : 1;
  const weight = (file: string) =>
    timings[file] > 0 && Number.isFinite(timings[file])
      ? timings[file]
      : fallback;
  const loads = Array<number>(count).fill(0);
  [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))
    .forEach((file) => {
      const index = loads.indexOf(Math.min(...loads));
      shards[index].push(file);
      loads[index] += weight(file);
    });
  return shards;
}

// Advisory weights from top-level test durations, excluding indented steps.
// Setup/typechecking overhead is included separately in shard wall times.
export function parseFileTimes(text: string): Record<string, number> {
  const times: Record<string, number> = {};
  let file: string | undefined;
  for (const line of text.split('\n')) {
    const heading = /^running \d+ tests? from \.\/(tests\/[^\s]+\.ts)$/.exec(
      line,
    );
    if (heading) {
      file = heading[1];
      times[file] = 0.01;
    } else if (file && /^\S.* \.\.\. (?:ok|FAILED) \(/.test(line)) {
      const duration = / \(([^()]*)\)$/.exec(line)?.[1] ?? '';
      for (const part of duration.matchAll(/([\d.]+)(ms|µs|s|m|h)/g)) {
        times[file] += +part[1] *
          ({ ms: 0.001, 'µs': 0.000001, s: 1, m: 60, h: 3600 }[part[2]] ?? 0);
      }
    }
  }
  return times;
}

export function parseSummary(text: string) {
  // Use the last top-level Deno summary, never counts printed by child tests.
  const summaries = [...text.matchAll(
    /^(?:ok|FAILED) \| (\d+) passed(?: \([^\n]*?\))? \| (\d+) failed(?: \([^\n]*?\))?(?: \| (\d+) ignored)?/gm,
  )];
  const summary = summaries.at(-1);
  return summary
    ? { passed: +summary[1], failed: +summary[2], ignored: +(summary[3] ?? 0) }
    : undefined;
}

async function command(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
) {
  const status = await new Deno.Command(cmd, {
    args,
    stdout: 'inherit',
    stderr: 'inherit',
    cwd: options.cwd,
    env: { NO_COLOR: '1', ...options.env },
  }).spawn().status;
  if (!status.success) {
    throw new Error(`${cmd} ${args.join(' ')}: exit ${status.code}`);
  }
}

// Processes, Workers and discovered routes are independent module entries, not
// necessarily imports of a test file. Include them all, never ambient caches or
// generated fixtures, and let the frozen lock resolve their dependencies.
export async function cacheEntries(root = '.'): Promise<string[]> {
  const entries: string[] = [];
  async function visit(directory: string) {
    for await (const entry of Deno.readDir(`${root}/${directory}`)) {
      if (
        entry.name.startsWith('.') || entry.name === 'node_modules' ||
        (directory === '' && entry.name === 'data')
      ) continue;
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (
        path.startsWith('web/') && path !== 'web/src' &&
        !/^web\/src\/(?:protocol|client)(?:\/|$)/.test(path)
      ) continue;
      if (entry.isDirectory) await visit(path);
      else if (entry.isFile && /\.(?:[cm]?ts|tsx)$/.test(entry.name)) {
        entries.push(path);
      }
    }
  }
  await visit('');
  return entries.sort();
}

export async function verifyCache(entries: string[], run = command) {
  // Resolution only: no test/server execution or duplicate typecheck. A missing
  // registry manifest, source or npm package fails preparation without a fetch.
  await run(Deno.execPath(), [
    'test',
    '--frozen',
    '--cached-only',
    '--no-run',
    '--no-check',
    ...entries,
  ]);
}

export async function prepareCache(entries: string[], run = command) {
  await run(Deno.execPath(), ['cache', '--frozen', ...entries]);
  await verifyCache(entries, run);
}

async function nativeOutputs(directory: string): Promise<string> {
  const files: string[] = [];
  async function visit(path: string) {
    for await (const entry of Deno.readDir(path)) {
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory) await visit(child);
      else if (
        entry.isFile &&
        (/\.(o|so)$/.test(entry.name) || child === `${directory}/test/driver`)
      ) files.push(child);
    }
  }
  await visit(directory);
  const hashes = await Promise.all(
    files.sort().map(async (path) => {
      const hash = await crypto.subtle.digest(
        'SHA-256',
        await Deno.readFile(path),
      );
      return [path, Array.from(new Uint8Array(hash))];
    }),
  );
  return JSON.stringify(hashes);
}

type NativeSelection = { staged: boolean; changes?: string[] };

export function shouldBuildNative(
  { staged, changes, stampMatches }: NativeSelection & {
    stampMatches: boolean;
  },
): boolean {
  return !staged || !stampMatches || changes === undefined ||
    changes.some((path) => path.startsWith('helper/raop/'));
}

export async function buildNative(
  directory = 'helper/raop',
  imageIdFile = '/usr/local/share/melofon-native-build-id',
  run = command,
  selection: NativeSelection = { staged: false },
) {
  const imageId = await Deno.readTextFile(imageIdFile);
  const identity = () =>
    nativeOutputs(directory).then((outputs) =>
      JSON.stringify({ imageId, outputs })
    );
  const stamp = `${directory}/.dev-image-id`;
  let previous: string | undefined;
  try {
    previous = await Deno.readTextFile(stamp);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const stampMatches = previous === await identity();
  if (!shouldBuildNative({ ...selection, stampMatches })) {
    console.log(
      'Native build and probes skipped: build stamp matches and no native path is staged',
    );
    return;
  }
  if (!stampMatches) {
    await run('make', ['-C', directory, 'clean']);
  }
  await run('make', ['-C', directory, '-j1', 'test']);
  await Deno.writeTextFile(stamp, await identity());
}

type Plan = { shards: string[][]; started: number; staged?: boolean };
type Result = {
  success: boolean;
  seconds: number;
  summary?: ReturnType<typeof parseSummary>;
  timings: Record<string, number>;
};

async function testFiles(): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir('tests')) {
    if (
      entry.isFile && entry.name.endsWith('.ts') &&
      !/-browser-.*\.test\.ts$/.test(entry.name)
    ) {
      files.push(`tests/${entry.name}`);
    }
  }
  return files.sort();
}

async function prepareWeb() {
  // Only the backend cache is archived for the offline shards and Chromium.
  const env = { DENO_DIR: `${Deno.cwd()}/.test-tmp/web-deno` };
  const deno = Deno.execPath();
  const config = ['--config', 'web/deno.json'];
  await command(deno, ['install', '--frozen'], { cwd: 'web', env });
  await command(deno, ['fmt', ...config, '--check', 'web'], { env });
  await command(deno, ['lint', ...config, 'web'], { env });
  await command(deno, ['task', ...config, '--cwd', 'web', 'check'], { env });
  await command(deno, ['task', 'build:web'], { env });
}

async function prepare(
  directory: string,
  count: number,
  changesFile?: string,
  staged = false,
) {
  await command(Deno.execPath(), ['task', 'check']);
  await command(Deno.execPath(), ['check', 'scripts/test-runner.ts']);
  await prepareWeb();
  if (Deno.args.includes('--check-only')) return;
  // Browser cases are checked and cached above/below, but have their own gate.
  const files = await testFiles();
  const changes = changesFile
    ? (await Deno.readTextFile(changesFile)).split('\0').filter(Boolean)
    : undefined;
  const selected = selectFiles(files, changes);
  console.log(`Selected ${selected.length}/${files.length} test files`);
  await buildNative(undefined, undefined, undefined, { staged, changes });
  if (staged && selected.length === 0) {
    console.log('No staged tests selected; skipping shards');
    return;
  }
  const timings = JSON.parse(
    await Deno.readTextFile('scripts/test-timings.json'),
  );
  const shards = shardFiles(selected, count, timings);
  const entries = await cacheEntries();
  await prepareCache(entries);
  console.log(`Offline cache verified: ${entries.length} module entries`);
  await Deno.writeTextFile(
    `${directory}/plan.json`,
    JSON.stringify({ shards, started: Date.now(), staged }),
  );
  for (let i = 0; i < shards.length; i++) {
    const estimate = shards[i].reduce(
      (sum, file) => sum + (timings[file] ?? 0),
      0,
    );
    console.log(
      `Planned shard ${i + 1}/${count}: ${shards[i].length} files, ${
        estimate.toFixed(2)
      }s measured tests`,
    );
  }
}

// These tests observe the production timer being installed by the first owner
// and cleared by the last. Run them in a separate Deno invocation without the
// preload, whose lease would hide those transitions.
const zeroOwnerFiles = new Set([
  'tests/heartbeat.test.ts',
  'tests/heartbeat-server.test.ts',
  'tests/heartbeat-native.test.ts',
]);

export function testBatches(files: string[]) {
  return [
    {
      preload: ['--preload=./tests/helpers/test-heartbeat.ts'],
      files: files.filter((file) => !zeroOwnerFiles.has(file)),
    },
    {
      preload: [],
      files: files.filter((file) => zeroOwnerFiles.has(file)),
    },
  ].filter((batch) => batch.files.length > 0);
}

// Deno 2.9 test flags that accept a required value in a separate argument.
// Optional values generally require '=', except for --lock.
const separateTestOptionValues = new Set([
  '-c',
  '--cert',
  '--conditions',
  '--config',
  '--coverage-threshold',
  '--ext',
  '--filter',
  '--import-map',
  '--inspect-publish-uid',
  '--junit-path',
  '--location',
  '--log-level',
  '--min-dep-age',
  '--node-modules-linker',
  '--preload',
  '--related',
  '--repeats',
  '--reporter',
  '--require',
  '--retry',
  '--seed',
  '--shard',
]);

export function splitTestArgs(args: string[]) {
  const options: string[] = [];
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      // Deno passes everything after '--' to the test modules.
      options.push(...args.slice(i));
      break;
    }
    if (!arg.startsWith('-')) {
      files.push(arg);
      continue;
    }
    options.push(arg);
    const next = args[i + 1];
    if (
      next !== undefined &&
      (separateTestOptionValues.has(arg) ||
        (arg === '--lock' && !next.startsWith('-')))
    ) {
      options.push(next);
      i++;
    }
  }
  return { options, files };
}

async function runTestTask(args: string[]) {
  const { options, files: paths } = splitTestArgs(args);
  // Optional file arguments narrow the task to a subset of tests/*.ts.
  const files = paths.length
    ? paths.map((path) => path.replace(/^\.\//, ''))
    : await testFiles();
  for (const file of files) {
    if (!/^tests\/[^/]+\.ts$/.test(file)) {
      throw new Error(`Expected a top-level test file: ${file}`);
    }
  }
  for (const batch of testBatches(files)) {
    const status = await new Deno.Command(Deno.execPath(), {
      args: [
        'test',
        '--env',
        '--allow-net',
        '--allow-env',
        '--allow-read',
        '--allow-write',
        '--allow-ffi',
        '--allow-sys',
        '--allow-run',
        '--node-modules-dir=auto',
        ...batch.preload,
        ...batch.files,
        ...options,
      ],
    }).spawn().status;
    if (!status.success && !Deno.exitCode) Deno.exitCode = status.code;
  }
}

async function runShard(directory: string, plan: Plan, index: number) {
  const started = performance.now();
  const files = plan.shards[index - 1];
  if (!files) throw new Error('Invalid shard index');
  const totals = { passed: 0, failed: 0, ignored: 0 };
  const result: Result = {
    success: true,
    seconds: 0,
    summary: totals,
    timings: {},
  };
  for (const batch of testBatches(files)) {
    const tmp = `${Deno.env.get('TMPDIR')}/shard-${index}`;
    await Deno.mkdir(tmp, { recursive: true });
    const label = batch.preload.length
      ? 'Shard'
      : 'Zero-owner heartbeat batch in shard';
    const batchName = `${label} ${index}/${plan.shards.length}`;
    console.log(`${batchName}: ${batch.files.length} files`);
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        'test',
        '--frozen',
        '--cached-only',
        '--env',
        // Native identity probes read /proc/self/maps, which requires -A.
        // The rootless container remains the execution boundary.
        '--allow-all',
        '--node-modules-dir=auto',
        ...batch.preload,
        ...batch.files,
      ],
      // Normal prepared shards require coverage even when Git is unavailable.
      // Staged shards reuse the index paths captured by the host launcher.
      env: {
        TMPDIR: tmp,
        NO_COLOR: '1',
        MELOFON_NATIVE_TESTS: plan.staged ? '' : '1',
        ...(plan.staged
          ? {
            MELOFON_CHANGED: 'staged',
            MELOFON_STAGED_CHANGES_FILE: `${directory}/changes`,
          }
          : {}),
      },
      stdout: 'piped',
      stderr: 'piped',
    }).output();
    const decoder = new TextDecoder();
    const stdout = decoder.decode(output.stdout);
    console.log(`\n--- ${batchName} (exit ${output.code}) ---`);
    console.log(stdout);
    const stderr = decoder.decode(output.stderr);
    if (stderr) console.error(stderr);
    const summary = parseSummary(stdout);
    if (!summary) console.error(`${batchName}: no final test summary`);
    if (!output.success || !summary || summary.failed !== 0) {
      result.success = false;
    }
    if (summary) {
      for (const key of ['passed', 'failed', 'ignored'] as const) {
        totals[key] += summary[key];
      }
    }
    Object.assign(result.timings, parseFileTimes(stdout));
  }
  result.seconds = (performance.now() - started) / 1000;
  await Deno.writeTextFile(
    `${directory}/shard-${index}.json`,
    JSON.stringify(result),
  );
  console.log(
    `Shard ${index}/${plan.shards.length}: ${
      result.seconds.toFixed(2)
    }s wall; ${result.success ? 'passed' : 'FAILED'}`,
  );
  if (!result.success) Deno.exitCode = 1;
}

async function summarize(directory: string, plan: Plan, only?: number) {
  const totals = { passed: 0, failed: 0, ignored: 0 };
  const timings: Record<string, number> = {};
  let failed = 0;
  for (let index = 1; index <= plan.shards.length; index++) {
    if (only !== undefined && index !== only) continue;
    try {
      const result: Result = JSON.parse(
        await Deno.readTextFile(`${directory}/shard-${index}.json`),
      );
      if (!result.success) failed++;
      if (result.summary) {
        for (const key of ['passed', 'failed', 'ignored'] as const) {
          totals[key] += result.summary[key];
        }
      }
      Object.assign(timings, result.timings);
      console.log(
        `Shard ${index}/${plan.shards.length}: ${
          result.seconds.toFixed(2)
        }s wall; ${result.success ? 'passed' : 'FAILED'}`,
      );
    } catch (error) {
      console.error(`Shard ${index}: missing/invalid result`, error);
      failed++;
    }
  }
  const sorted = Object.fromEntries(
    Object.keys(timings).sort().map((
      file,
    ) => [file, +timings[file].toFixed(3)]),
  );
  await Deno.writeTextFile(
    `${directory}/timings.json`,
    JSON.stringify(sorted, null, 2) + '\n',
  );
  console.log(
    `\nCombined: ${totals.passed} passed | ${totals.failed} failed | ${totals.ignored} ignored; ${failed} failing shards; ${
      ((Date.now() - plan.started) / 1000).toFixed(2)
    }s shard wall`,
  );
  if (failed) Deno.exitCode = 1;
}

async function main() {
  const [mode, ...rest] = Deno.args;
  if (mode === 'task') return await runTestTask(rest);
  const [directory, ...args] = rest;
  if (!directory) throw new Error('A run directory is required');
  if (mode === 'prepare') {
    const count = Number(args[0]);
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new Error('Invalid shard count');
    }
    await prepare(
      directory,
      count,
      args[1] === '--check-only' ? undefined : args[1],
      args.includes('--staged'),
    );
  } else {
    const plan: Plan = JSON.parse(
      await Deno.readTextFile(`${directory}/plan.json`),
    );
    if (mode === 'run-shard' && plan.shards.length !== Number(args[1])) {
      throw new Error('Prepared shard count differs from --shard i/N');
    }
    if (mode === 'run-shard') await runShard(directory, plan, Number(args[0]));
    else if (mode === 'summarize') {
      await summarize(directory, plan, args[0] ? Number(args[0]) : undefined);
    } else throw new Error(`Unknown mode: ${mode}`);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error);
    Deno.exitCode = 1;
  }
}
