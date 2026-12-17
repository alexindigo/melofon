// Core-owned HLS outputs. Native work is injected by app.media; hats receive
// facts and leases, never filesystem paths or cache-admission responsibilities.
import { createHash } from 'node:crypto';
import type { State } from './state.ts';
import { createOperationScope } from './operations.ts';
import { abortable } from './net-address.ts';
import { hlsLayoutId, targetDuration } from './hls-plan.ts';

export interface HlsOptions {
  kbps?: number;
  width?: number;
  height?: number;
  audioTrack?: number;
  dimensionField?: 'size' | 'bitRate';
}
/** Request policy, checked before cache reuse and never passed to encoding. */
export interface HlsAdmissionSettings {
  maxRenditions: number;
  maxDimension: number;
  maxKbps: number;
}
/** Output policy shared by the cache signature and its native producer. */
export interface HlsEncodingSettings {
  segmentSeconds: number;
  audioKbps: number;
  videoKbps: number;
  preset: string;
  threads: number;
  quality: number;
  ladder: string[];
}
export interface HlsDimensions {
  width: number;
  height: number;
}
export interface HlsFacts extends HlsDimensions {
  layoutId: string;
}
export interface HlsTimingFacts {
  durationSec?: number;
  frameTimesSec?: number[];
  remuxKeyframesSec?: number[];
  audioLeadSec?: number;
  sourceKbps?: number;
}
export interface HlsSourceFacts extends HlsDimensions, HlsTimingFacts {}
export interface HlsView extends HlsFacts {
  segments: { duration: number }[];
  targetDuration: number;
  complete: boolean;
  bandwidth: number;
  /** A caller-supplied signal carries its deadline across view acquisition. */
  segment(
    index: number,
    requestSignal?: AbortSignal,
    expectedLayout?: string,
  ): Promise<ReadableStream<Uint8Array> | null>;
  release(): Promise<void>;
}
interface Playlist extends HlsDimensions {
  durations: number[];
  targetDuration: number;
  bandwidth: number;
}
type MuxedPlaylist = Pick<
  Playlist,
  'durations' | 'targetDuration' | 'bandwidth'
>;
export interface HlsPublisher {
  plan(facts: HlsDimensions, durations: number[], bandwidth: number): void;
  progress(): Promise<void>;
}
type Producer = (
  path: string,
  dir: string,
  options: HlsOptions,
  settings: HlsEncodingSettings,
  publish: HlsPublisher,
  signal: AbortSignal,
  source: HlsSourceFacts,
) => Promise<HlsDimensions | null>;
interface Entry {
  source: Source;
  users: number;
  running: boolean;
  failure: AbortController;
  waiters: Set<() => void>;
  playlist?: { plan: Playlist; layoutId: string } | null;
  measuredBandwidth?: number;
  readyCount: number;
  completion?: Promise<void>;
}
interface Source {
  path: string;
  size: number;
  mtime: number | undefined;
  dimensions: Promise<HlsDimensions | null>;
  timing?: Promise<HlsTimingFacts>;
  users: number;
}

const SEGMENT_WAIT_MS = 30_000;
const PLAN_TOLERANCE_SEC = 0.5;

export function hlsSegmentSignal(requestSignal: AbortSignal): AbortSignal {
  return AbortSignal.any([requestSignal, AbortSignal.timeout(SEGMENT_WAIT_MS)]);
}

function matchesPlan(plan: Playlist, actual: MuxedPlaylist): boolean {
  if (
    plan.durations.length !== actual.durations.length ||
    !Number.isSafeInteger(plan.targetDuration) ||
    plan.targetDuration < actual.targetDuration
  ) return false;
  let drift = 0;
  return plan.durations.every((duration, index) => {
    const delta = duration - actual.durations[index];
    drift += delta;
    return Number.isFinite(duration) && duration > 0 &&
      Math.round(duration) <= plan.targetDuration &&
      Math.abs(delta) <= PLAN_TOLERANCE_SEC &&
      Math.abs(drift) <= PLAN_TOLERANCE_SEC;
  });
}

function segmentPath(dir: string, index: number): string {
  return `${dir}/seg${index}.ts`;
}

function notifyWaiters(entry: Entry): void {
  for (const changed of entry.waiters) changed();
}

function waitForEntry(
  entry: Entry,
  signal: AbortSignal,
  ready: () => boolean,
): Promise<void> {
  signal.throwIfAborted();
  if (ready()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    function cleanup() {
      entry.waiters.delete(changed);
      signal.removeEventListener('abort', aborted);
    }
    function aborted() {
      cleanup();
      reject(signal.reason);
    }
    function changed() {
      if (!ready()) return;
      cleanup();
      resolve();
    }
    entry.waiters.add(changed);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

export const HLS_MAX_DIMENSION = 4096;
const ADMISSION_DEFAULTS: HlsAdmissionSettings = {
  maxRenditions: 8,
  maxDimension: HLS_MAX_DIMENSION,
  maxKbps: 100000,
};
const ENCODING_DEFAULTS: HlsEncodingSettings = {
  segmentSeconds: 10,
  audioKbps: 128,
  videoKbps: 2000,
  preset: 'veryfast',
  threads: 2,
  quality: 23,
  // Bounding boxes, never upscale for bitrate-only requests. Preserve aspect
  // ratio and round to even pixels. Explicit WxH requests specify exact size.
  ladder: [
    '500@426x240',
    '1000@640x360',
    '2000@854x480',
    '4000@1280x720',
    '8000@1920x1080',
  ],
};

export class HlsError extends Error {
  readonly code = 'invalid_field';
  constructor(message: string, readonly field?: HlsOptions['dimensionField']) {
    super(message);
    this.name = 'HlsError';
  }
}

export function fitVideoDimensions(
  source: HlsDimensions,
  box: HlsDimensions,
): HlsDimensions {
  const ratio = Math.min(
    1,
    box.width / source.width,
    box.height / source.height,
  );
  return {
    width: Math.max(2, Math.floor(source.width * ratio / 2) * 2),
    height: Math.max(2, Math.floor(source.height * ratio / 2) * 2),
  };
}

/** One output geometry policy for admission and the native encoder. */
export function hlsDimensions(
  source: HlsDimensions,
  options: HlsOptions,
  config: HlsEncodingSettings,
): HlsDimensions {
  let { width, height } = source;
  if (options.width !== undefined && options.height !== undefined) {
    if (options.width > width || options.height > height) {
      throw new HlsError(
        'HLS dimensions exceed the source',
        options.dimensionField,
      );
    }
    width = options.width;
    height = options.height;
  } else if (options.kbps !== undefined) {
    const ladder = config.ladder.map((rung) => rung.split(/[@x]/).map(Number))
      .sort((a, b) => a[0] - b[0]);
    const box = ladder.find((rung) => rung[0] >= options.kbps!) ??
      ladder.at(-1);
    if (box) {
      return fitVideoDimensions(source, { width: box[1], height: box[2] });
    }
  }
  return { width, height };
}

export function createHlsCache(
  produce: Producer,
  probeDimensions: (
    path: string,
    signal: AbortSignal,
  ) => Promise<HlsDimensions | null>,
  { state, probeTiming }: {
    state?: Pick<State, 'declare' | 'getTyped'>;
    probeTiming?: (
      path: string,
      signal: AbortSignal,
    ) => Promise<HlsTimingFacts>;
  } = {},
) {
  state?.declare('media.hlsCacheMegabytes', {
    type: 'number',
    minimum: 0,
    default: 2048,
  });
  for (
    const name of [
      'segmentSeconds',
      'audioKbps',
      'videoKbps',
      'threads',
    ] as const
  ) {
    state?.declare(`media.hls.${name}`, {
      type: 'integer',
      minimum: 1,
      default: ENCODING_DEFAULTS[name],
    });
  }
  for (const [name, value] of Object.entries(ADMISSION_DEFAULTS)) {
    state?.declare(`media.hls.${name}`, {
      type: 'integer',
      minimum: 1,
      default: value,
    });
  }
  state?.declare('media.hls.preset', {
    type: 'string',
    enum: [
      'ultrafast',
      'superfast',
      'veryfast',
      'faster',
      'fast',
      'medium',
      'slow',
      'slower',
      'veryslow',
    ],
    default: ENCODING_DEFAULTS.preset,
  });
  state?.declare('media.hls.quality', {
    type: 'integer',
    minimum: 0,
    maximum: 51,
    default: ENCODING_DEFAULTS.quality,
  });
  state?.declare('media.hls.ladder', {
    type: 'array',
    items: { type: 'string', pattern: '^[1-9][0-9]*@[1-9][0-9]*x[1-9][0-9]*$' },
    default: ENCODING_DEFAULTS.ladder,
  });
  const entries = new Map<string, Entry>();
  const operations = createOperationScope('HLS');
  const sources = new Map<string, Source>();
  let serial = Promise.resolve();
  const exclusive = <T>(run: () => T | Promise<T>): Promise<T> => {
    const pending = serial.then(run);
    serial = pending.then(() => {}, () => {});
    return pending;
  };
  // View and segment leases share cleanup admission. Late release still drops
  // its reference, but prune cannot enter settings after this owner is closed.
  const settleLease = (run: () => Promise<void>) => {
    const release = () => exclusive(run);
    return operations.closed ? release() : operations.run(release);
  };
  // Source facts have the same lifetime/budget as their rendition entries,
  // plus the requests currently inspecting/admitting them. No independent LRU.
  const retireSources = () => {
    const retained = new Set(
      [...entries.values()].map((entry) => entry.source),
    );
    for (const [path, source] of sources) {
      if (!source.users && !retained.has(source)) sources.delete(path);
    }
  };
  async function sourceFor(path: string): Promise<Source | null> {
    const stat = await Deno.stat(path).catch(() => null);
    return exclusive(() => {
      if (!stat) {
        sources.delete(path);
        return null;
      }
      const mtime = stat.mtime?.getTime();
      let source = sources.get(path);
      if (!source || source.size !== stat.size || source.mtime !== mtime) {
        source = {
          path,
          size: stat.size,
          mtime,
          // Install the shared promise before starting asynchronous inspection.
          dimensions: operations.run(({ signal }) =>
            Promise.resolve().then(() => probeDimensions(path, signal))
          ),
          users: 0,
        };
        sources.set(path, source);
      }
      source.users++;
      return source;
    });
  }
  /** Load only the settings declared by this policy's typed defaults. */
  const settings = async <T extends object>(defaults: T): Promise<T> => {
    const value = { ...defaults };
    for (const key of Object.keys(defaults)) {
      const v = await state?.getTyped(`media.hls.${key}`);
      if (v !== undefined) Object.assign(value, { [key]: v });
    }
    return value;
  };
  async function manifest(dir: string): Promise<MuxedPlaylist> {
    const text = await Deno.readTextFile(`${dir}/index.m3u8`);
    const [header, ...lines] = text.trimEnd().split(/\r?\n/);
    if (header !== '#EXTM3U' || lines.pop() !== '#EXT-X-ENDLIST') {
      throw new Error('Unfinished HLS output');
    }
    const durations: number[] = [];
    let duration: number | undefined;
    let target: number | undefined;
    for (const line of lines) {
      if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        const raw = line.slice('#EXT-X-TARGETDURATION:'.length);
        if (target !== undefined || !/^\d+$/.test(raw)) {
          throw new Error('Invalid HLS target duration');
        }
        target = Number(raw);
      } else if (line.startsWith('#EXTINF:')) {
        const raw = line.match(/^#EXTINF:(\d+(?:\.\d+)?),/)?.[1];
        if (duration !== undefined || !raw) {
          throw new Error('Invalid HLS segment duration');
        }
        duration = Number(raw);
        if (!Number.isFinite(duration) || duration <= 0) {
          throw new Error('Invalid HLS segment duration');
        }
      } else if (line && !line.startsWith('#')) {
        if (line !== `seg${durations.length}.ts` || duration === undefined) {
          throw new Error('Invalid HLS segment sequence');
        }
        durations.push(duration);
        duration = undefined;
      }
    }
    if (duration !== undefined || !durations.length) {
      throw new Error('Incomplete HLS segment sequence');
    }
    if (target === undefined || !Number.isSafeInteger(target)) {
      throw new Error('Invalid HLS target duration');
    }
    const muxedTarget = target;
    if (durations.some((duration) => Math.round(duration) > muxedTarget)) {
      throw new Error('HLS segment exceeds target duration');
    }
    let bandwidth = 0;
    for (const [index, duration] of durations.entries()) {
      const stat = await Deno.stat(segmentPath(dir, index));
      if (!stat.isFile || !stat.size) throw new Error('Empty HLS segment');
      bandwidth = Math.max(
        bandwidth,
        Math.ceil(stat.size * 8 / duration),
      );
    }
    // FFmpeg can write 0 when the entire clip rounds to less than a second.
    return { durations, targetDuration: Math.max(1, target), bandwidth };
  }

  async function persistPlaylist(dir: string, playlist: Playlist) {
    const path = `${dir}/facts.json`;
    await Deno.writeTextFile(`${path}.tmp`, JSON.stringify(playlist));
    await Deno.rename(`${path}.tmp`, path);
  }

  async function restorePlaylist(dir: string) {
    const saved = JSON.parse(await Deno.readTextFile(`${dir}/facts.json`)) as
      & Omit<Playlist, 'targetDuration'>
      & { targetDuration?: number };
    const actual = await manifest(dir);
    const plan = {
      ...saved,
      targetDuration: saved.targetDuration ?? targetDuration(saved.durations),
    };
    if (matchesPlan(plan, actual)) return { playlist: plan, actual };
    const playlist = { width: saved.width, height: saved.height, ...actual };
    await persistPlaylist(dir, playlist);
    return { playlist, actual };
  }

  async function publishFinalizedSegments(entry: Entry, dir: string) {
    // FFmpeg writes to .ts.tmp and atomically renames when a segment closes.
    // The last segment also needs a successful muxer close and end marker.
    const playlist = entry.playlist?.plan;
    if (!playlist) return;
    const limit = playlist.durations.length - 1;
    const before = entry.readyCount;
    while (entry.readyCount < limit) {
      try {
        const stat = await Deno.stat(segmentPath(dir, entry.readyCount));
        if (!stat.isFile || !stat.size) throw new Error('Empty HLS segment');
        entry.measuredBandwidth = Math.max(
          entry.measuredBandwidth ?? 0,
          Math.ceil(stat.size * 8 / playlist.durations[entry.readyCount]),
        );
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        break;
      }
      entry.readyCount++;
    }
    if (entry.readyCount !== before) notifyWaiters(entry);
  }

  async function removeFailed(dir: string, entry: Entry) {
    if (
      entries.get(dir) === entry && entry.failure.signal.aborted &&
      !entry.users && !entry.running
    ) {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
      entries.delete(dir);
    }
  }
  // Include old nested M4.6 output directories in the budget as well as current
  // hashed outputs. Directory mtimes persist recency across process restarts.
  async function prune(root: string) {
    // Late view/read-lease release is harmless after process close and must
    // not reenter the settings store. Admitted cleanup is joined by close.
    if (operations.closed) return;
    const limit =
      Number(await state?.getTyped('media.hlsCacheMegabytes') ?? 2048) * 1024 *
      1024;
    const outputs: { dir: string; bytes: number; time: number }[] = [];
    async function walk(dir: string): Promise<number> {
      let bytes = 0;
      let output = entries.has(dir) || /\/[a-f0-9]{64}$/.test(dir);
      const children: string[] = [];
      for await (const item of Deno.readDir(dir)) {
        if (item.isFile) {
          const stat = await Deno.stat(`${dir}/${item.name}`).catch((error) => {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
            return null; // muxer atomically renames its playlist temporary
          });
          bytes += stat?.size ?? 0;
          if (item.name === 'index.m3u8' || item.name === 'facts.json') {
            output = true;
          }
        } else if (item.isDirectory) children.push(`${dir}/${item.name}`);
      }
      for (const child of children) bytes += await walk(child);
      if (output) {
        outputs.push({
          dir,
          bytes,
          time: (await Deno.stat(dir)).mtime?.getTime() ?? 0,
        });
      }
      return bytes;
    }
    let total = await walk(root);
    for (const output of outputs.sort((a, b) => a.time - b.time)) {
      if (total <= limit) break;
      const entry = entries.get(output.dir);
      if (entry?.running || entry?.users) continue;
      await Deno.remove(output.dir, { recursive: true });
      entries.delete(output.dir);
      total -= output.bytes;
    }
    retireSources();
  }

  async function dropLease(root: string, dir: string, entry: Entry) {
    entry.users--;
    await removeFailed(dir, entry);
    await prune(root);
  }
  const acquire = async (
    source: Source,
    dimensions: HlsDimensions,
    root: string,
    options: HlsOptions,
    config: HlsEncodingSettings,
    signal: AbortSignal,
  ): Promise<HlsView | null> => {
    const { path } = source;
    const signature = JSON.stringify([
      3,
      path,
      source.size,
      source.mtime,
      [options.kbps, options.width, options.height, options.audioTrack],
      config,
    ]);
    const key = createHash('sha256').update(signature).digest('hex');
    const dir = `${root}/${key}`;
    const entry = await exclusive(async () => {
      signal.throwIfAborted();
      await Deno.mkdir(root, { recursive: true });
      signal.throwIfAborted();
      let entry = entries.get(dir);
      if (!entry) {
        entry = {
          source,
          users: 0,
          running: true,
          failure: new AbortController(),
          waiters: new Set(),
          readyCount: 0,
        };
        entries.set(dir, entry);
        const current = entry;
        // Install the admission entry before the asynchronous worker begins.
        current.completion = operations.run(async ({ signal }) => {
          function announce(playlist: Playlist) {
            if (current.playlist?.plan !== playlist) {
              current.playlist = {
                plan: playlist,
                layoutId: hlsLayoutId(playlist.durations),
              };
            }
            notifyWaiters(current);
          }
          function finish(playlist: Playlist, measuredBandwidth: number) {
            current.measuredBandwidth = measuredBandwidth;
            current.readyCount = playlist.durations.length;
            announce(playlist);
          }
          try {
            try {
              const { playlist, actual } = await restorePlaylist(dir);
              signal.throwIfAborted();
              finish(playlist, actual.bandwidth);
              return;
            } catch {
              /* Absent/interrupted output is rebuilt, never a cache hit. */
            }
            signal.throwIfAborted();
            await Deno.remove(dir, { recursive: true }).catch((error) => {
              if (!(error instanceof Deno.errors.NotFound)) {
                throw error;
              }
            });
            await Deno.mkdir(dir);
            // Share the scan across renditions, but only after a cache miss.
            const timing = await (source.timing ??= operations.run(
              ({ signal }) => probeTiming?.(path, signal) ?? {},
            ));
            signal.throwIfAborted();
            const result = await produce(
              path,
              dir,
              options,
              config,
              {
                plan(facts, durations, bandwidth) {
                  signal.throwIfAborted();
                  announce({
                    ...facts,
                    durations,
                    targetDuration: targetDuration(durations),
                    bandwidth,
                  });
                },
                progress: () => publishFinalizedSegments(current, dir),
              },
              signal,
              { ...dimensions, ...timing },
            );
            signal.throwIfAborted();
            if (!result) throw new Error('HLS encode failed');
            const actual = await manifest(dir);
            const plan = current.playlist?.plan;
            const playlist = plan && matchesPlan(plan, actual)
              ? plan
              : { ...result, ...actual };
            await persistPlaylist(dir, playlist);
            signal.throwIfAborted();
            finish(playlist, actual.bandwidth);
          } catch {
            current.playlist = null;
            current.failure.abort(new Error('Unable to prepare HLS segment'));
            notifyWaiters(current);
          } finally {
            current.running = false;
            await exclusive(async () => {
              await removeFailed(dir, current);
              await prune(root);
            });
          }
        }).catch(() => {/* Output and waiters are settled before pruning. */});
      } else {
        // A persisted rendition can outlive its earlier inspection record.
        // Keep the current stat-matched facts alive when reusing that output.
        entry.source = source;
      }
      entry.users++;
      return entry;
    });
    let released = false;
    const releaseLease = () =>
      settleLease(async () => {
        if (released) return;
        released = true;
        await dropLease(root, dir, entry);
      });
    const release = releaseLease;
    try {
      await waitForEntry(entry, signal, () => entry.playlist !== undefined);
      signal.throwIfAborted();
      const published = entry.playlist;
      if (!published) {
        await release();
        return null;
      }
      const { plan, layoutId } = published;
      const { width, height, durations, targetDuration, bandwidth } = plan;
      const complete = entry.readyCount === durations.length;
      if (complete) await abortable(entry.completion!, signal);
      await Deno.utime(dir, new Date(), new Date());
      signal.throwIfAborted();
      return {
        width,
        height,
        layoutId,
        segments: durations.map((duration) => ({ duration })),
        targetDuration,
        bandwidth: complete
          ? entry.measuredBandwidth ?? bandwidth
          : Math.max(bandwidth, entry.measuredBandwidth ?? 0),
        complete,
        release,
        segment(index, requestSignal, expectedLayout) {
          if (
            operations.closed || released || !Number.isSafeInteger(index) ||
            index < 0 || index >= durations.length ||
            (expectedLayout !== undefined && expectedLayout !== layoutId)
          ) return Promise.resolve(null);
          return operations.run(async ({ signal: operationSignal }) => {
            const signal = AbortSignal.any([
              operationSignal,
              entry.failure.signal,
              requestSignal ?? AbortSignal.timeout(SEGMENT_WAIT_MS),
            ]);
            function layoutMatches() {
              if (expectedLayout !== undefined) {
                return expectedLayout === entry.playlist?.layoutId;
              }
              if (entry.playlist !== published) {
                throw new Error(
                  'HLS segment plan changed; reload the playlist',
                );
              }
              return true;
            }
            // A separate read lease survives release of the playlist's lease.
            const leased = await exclusive(() => {
              signal.throwIfAborted();
              if (released || !layoutMatches()) return false;
              entry.users++;
              return true;
            });
            if (!leased) return null;
            let done = false;
            const finish = async () => {
              if (done) return;
              done = true;
              await settleLease(() => dropLease(root, dir, entry));
            };
            let streaming = false;
            try {
              signal.throwIfAborted();
              if (index >= entry.readyCount) {
                await waitForEntry(
                  entry,
                  signal,
                  () =>
                    index < entry.readyCount || entry.playlist !== published,
                );
              }
              signal.throwIfAborted();
              if (!layoutMatches()) return null;
              const file = await Deno.open(segmentPath(dir, index));
              // The file belongs to acquisition until the stream is published.
              // Revocation must release it before this operation can settle.
              let valid = false;
              try {
                signal.throwIfAborted();
                valid = layoutMatches();
              } finally {
                if (!valid) file.close();
              }
              if (!valid) return null;
              const reader = file.readable.getReader();
              const stream = new ReadableStream<Uint8Array>({
                async pull(controller) {
                  try {
                    const next = await reader.read();
                    if (next.done) {
                      await finish();
                      controller.close();
                    } else controller.enqueue(next.value);
                  } catch (error) {
                    await finish();
                    controller.error(error);
                  }
                },
                async cancel(reason) {
                  try {
                    await reader.cancel(reason);
                  } finally {
                    await finish();
                  }
                },
              });
              streaming = true;
              return stream;
            } finally {
              if (!streaming) await finish();
            }
          });
        },
      };
    } catch {
      await release();
      return null;
    }
  };

  async function hlsRenditions(
    path: string,
    root: string,
    requested: HlsOptions[],
    signal: AbortSignal,
  ): Promise<HlsView[] | null> {
    const admission = await settings(ADMISSION_DEFAULTS);
    const encoding = await settings(ENCODING_DEFAULTS);
    signal.throwIfAborted();
    // Snapshot the whole request before source inspection or producer admission. Hats
    // cannot start an earlier valid rung before a later rung has been checked.
    if (!requested.length || requested.length > admission.maxRenditions) {
      throw new HlsError('HLS rendition count exceeds media.hls.maxRenditions');
    }
    const options = requested.map((option) => ({ ...option }));
    for (const option of options) {
      const { dimensionField, ...rendition } = option;
      if (
        Object.values(rendition).some((value) =>
          value !== undefined && (!Number.isSafeInteger(value) || value < 0)
        ) || option.kbps === 0 ||
        (option.width === undefined) !== (option.height === undefined) ||
        (option.width !== undefined &&
          (option.width < 2 || option.height! < 2 || option.width % 2 ||
            option.height! % 2))
      ) throw new HlsError('Invalid HLS rendition or audio track');
      if (
        (option.kbps ?? encoding.videoKbps) > admission.maxKbps ||
        encoding.audioKbps > admission.maxKbps
      ) {
        throw new HlsError('HLS bitrate exceeds media.hls.maxKbps');
      }
      if (
        (option.width ?? 0) > admission.maxDimension ||
        (option.height ?? 0) > admission.maxDimension
      ) {
        throw new HlsError(
          'HLS dimensions exceed media.hls.maxDimension',
          dimensionField,
        );
      }
    }
    const source = await sourceFor(path);
    if (!source) return null;
    const views: HlsView[] = [];
    try {
      const facts = await abortable(source.dimensions, signal);
      signal.throwIfAborted();
      if (!facts) return null;
      for (const option of options) {
        const { width, height } = hlsDimensions(facts, option, encoding);
        if (width > admission.maxDimension || height > admission.maxDimension) {
          throw new HlsError(
            'HLS dimensions exceed media.hls.maxDimension',
            option.dimensionField,
          );
        }
      }
      for (const option of options) {
        const view = await acquire(
          source,
          facts,
          root,
          option,
          encoding,
          signal,
        );
        if (!view) return null;
        views.push(view);
      }
      return views;
    } finally {
      try {
        if (views.length !== options.length) {
          for (const view of views) await view.release();
        }
      } finally {
        await exclusive(() => {
          source.users--;
          retireSources();
        });
      }
    }
  }
  return {
    hlsRenditions(path: string, root: string, options: HlsOptions[]) {
      return operations.run(({ signal }) =>
        hlsRenditions(path, root, options, signal)
      );
    },
    async hls(
      path: string,
      root: string,
      options: HlsOptions = {},
      { signal: callerSignal }: { signal?: AbortSignal } = {},
    ) {
      try {
        return (await operations.run(({ signal }) =>
          hlsRenditions(
            path,
            root,
            [options],
            callerSignal ? AbortSignal.any([signal, callerSignal]) : signal,
          )
        ))?.[0] ?? null;
      } catch (error) {
        if (callerSignal?.aborted) return null;
        throw error;
      }
    },
    close: operations.close,
  };
}
