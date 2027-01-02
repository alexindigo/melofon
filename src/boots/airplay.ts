// AirPlay lifecycle: engine/operator state survives temporary connections.
// One scheduler, per-output intent epochs, proven local-release barriers.
import type { Media } from '../media.ts';
import type { ArtworkService } from '../artwork.ts';
import {
  createPlaybackSource,
  type PlaybackSources,
} from '../playback-source.ts';
import { type Log, scopedLog } from '../logging.ts';
import { createOperationScope } from '../operations.ts';
import { type CommandHandle, createCommandLane } from '../command-authority.ts';
import { queueAlbum, queueCover, queueDisplay } from '../queue-source.ts';
import type { Notify } from '../notify.ts';
import type { CommandSource, Output, Outputs } from '../player.ts';
import type { Playback } from '../playback.ts';
import { createPlaybackReader } from '../playback-reader.ts';
import { crossfadeFrames, type CrossfadeRecord } from '../playback-mix.ts';
import type { TimelineSource } from '../playback-timeline.ts';
import type { PlaybackCapacity } from '../playback-capacity.ts';
import type { State } from '../state.ts';
import type { WaitClock } from '../song-wait.ts';
import { parseSetting, type SettingsSchema } from '../settings-schema.ts';
import {
  CONNECTION_STRATEGIES,
  type ConnectionStrategy,
} from '../connection-strategy.ts';
import type { AirplayDevices } from './airplay-device.ts';
import {
  type AirplayCancelResult,
  type AirplayPlaybackStream,
  type AirplayTransport,
  RAOP_MD_ARTWORK,
} from './airplay-profile.ts';
import { outputAuthority, outputPlayerId } from '../player-outputs.ts';
import type { PairingCommitResult } from '../speaker-credentials.ts';
import {
  SpeakerError,
  type SpeakerPairingView,
  type SpeakerSessionView,
} from '../speakers.ts';
import { PairingCompletedError } from '../speaker-errors.ts';
export { airplayOutputId } from './airplay-profile.ts';
export type { AirplayTransport, HelperEventFn } from './airplay-profile.ts';
export interface AirplayBootDeps {
  playerId?: number;
  capacity?: PlaybackCapacity;
  outputs: Outputs;
  playback: Playback;
  media: Media;
  sources?: PlaybackSources;
  notify: Notify;
  devices: AirplayDevices;
  artwork?: Pick<ArtworkService, 'cachedCover'>;
  state?: State;
  log?: Log;
  retryBackoffMs?: number[];
  /** Internal natural-boundary crossfade, in milliseconds; default 0. */
  crossfadeMs?: () => number;
  crossfadeObserved?: (record: CrossfadeRecord) => void;
  crossfadeWaiting?: (
    outgoingEntryId: number,
    incomingEntryId: number,
  ) => void | Promise<void>;
  retryTimer?: {
    set(callback: () => void, delayMs: number): { cancel(): void };
  };
  /** Counts how long a due song keeps people waiting. */
  waitClock?: WaitClock;
}
export const AIRPLAY_RETRY_KEY = 'airplay.retry';
const DEFAULT_SECONDS = [0, 2, 5, 10, 20, 30, 60];
const retrySchema: SettingsSchema = {
  type: 'array',
  items: { type: 'number', minimum: 0, maximum: 60 },
  storage: 'clampedNumberList',
  default: DEFAULT_SECONDS,
  description: 'Retry delays in seconds; an empty list disables retry',
};
export function parseRetryBackoff(raw: string | null): number[] | null {
  const seconds = raw === null
    ? DEFAULT_SECONDS
    : parseSetting(retrySchema, raw) as number[];
  return seconds.length ? seconds.map((v) => v * 1000) : null;
}
const HOLD_MS = 10_000;
const DEBUG = ['1', 'true'].includes(Deno.env.get('MELOFON_RAOP_DEBUG') ?? '');
let noCoverJpeg: Uint8Array | undefined;
function startupPlaceholder() {
  // Keep the startup artwork transaction even on an artwork cache miss.
  noCoverJpeg ??= Deno.readFileSync(
    new URL('./assets/airplay-no-cover.jpg', import.meta.url),
  );
  return { format: 'image/jpeg', bytes: noCoverJpeg } as const;
}
type View = ReturnType<Playback['playerView']>;
interface Epoch {
  generation: number;
  attempts: number;
  timer?: { cancel(): void };
  failed: boolean;
  contentError: boolean;
}
interface Grant {
  authority(): boolean;
  epoch: number;
  kind: 'explicit' | 'planned' | 'retry';
}
interface RuntimePin {
  timer?: ReturnType<typeof setTimeout>;
  saved: boolean;
  stopped: boolean;
  current(): boolean;
}
interface Runtime {
  authority(): boolean;
  transport: AirplayTransport | null;
  activationCurrent?: () => boolean;
  session: number;
  connected: boolean;
  authentication: SpeakerSessionView['authentication'];
  pin?: RuntimePin;
  entry: number | null;
  playbackGeneration: number;
  strategy: ConnectionStrategy;
  host: string;
  port: number;
  volume: number;
  held: boolean;
  deadline?: number;
  holdTimer?: ReturnType<typeof setTimeout>;
}
interface ResumeWork {
  command: CommandHandle;
  grant?: Grant;
  runtime?: Runtime;
  isCurrent(): boolean;
}

interface PairingWork {
  controller: AbortController;
  transport?: AirplayTransport;
  timer?: ReturnType<typeof setTimeout>;
  view: SpeakerPairingView;
  saved: boolean;
  stopped: boolean;
  commit?: Promise<PairingCommitResult>;
  interruption?: Promise<boolean | undefined>;
  release?: Promise<boolean>;
  authority(): boolean;
  current(): boolean;
}

export function createAirplayBoot(
  deps: AirplayBootDeps,
): {
  retry(id: string): Promise<void>;
  changeCredentials(id: string, save: () => Promise<void>): Promise<void>;
  pair(id: string): Promise<SpeakerPairingView>;
  hasPairing(id: string): boolean;
  cancelPairing(id: string): Promise<void>;
  submitPin(id: string, pin: string): Promise<SpeakerPairingView>;
  cancel(): void;
  close(): Promise<void>;
} {
  const { outputs, playback, media, notify } = deps;
  const operations = createOperationScope('AirPlay boot');
  let closeWork: Promise<void> | undefined;
  const sources = deps.sources ?? createPlaybackSource({ media });
  const detachSink = playback.attachSink({
    reanchor(mapping, commit) {
      const owner = stream;
      if (
        !owner || streamClosing || owner.mapping !== mapping ||
        !owner.sourceStarted
      ) return null;
      return cancelStream(owner, true, mapping, false, commit);
    },
    cutoff(mapping, intent, commit) {
      const owner = stream;
      if (
        !owner || streamClosing || owner.mapping !== mapping ||
        !owner.sourceStarted
      ) return null;
      // Capture idle intent before a native admission can wait on its lock.
      // Readiness/cutoff settlement must not extend the existing idle hold.
      owner.idleAt = performance.now();
      const captured = Promise.withResolvers<void>();
      const admitted = source?.stream === owner &&
        source.reader.admitted(mapping);
      const ready = cancelStream(
        owner,
        false,
        admitted ? mapping : undefined,
        intent === 'stop',
        (cutoff) => {
          try {
            commit(cutoff);
            captured.resolve();
          } catch (error) {
            captured.reject(error);
            throw error;
          }
        },
      );
      // No native source exists before its first append admission. Its bookmark
      // is the commanded origin, independent of an unrelated receiver retirement.
      if (!admitted) captured.resolve();
      void ready.then(
        () =>
          captured.reject(
            new Error('AirPlay cancellation had no source cutoff'),
          ),
        captured.reject,
      );
      return captured.promise;
    },
  });
  const capacityCurrent = () => deps.capacity?.authority() ?? (() => true);
  deps.state?.declare(AIRPLAY_RETRY_KEY, retrySchema);
  const log = deps.log ?? scopedLog('airplay');
  deps.state?.declare('airplay.pairingSeconds', {
    type: 'number',
    minimum: 0.01,
    maximum: 600,
    default: 120,
    description: 'Maximum lifetime of an explicit speaker pairing operation',
  });
  const devices = deps.devices;
  const retryTimer = deps.retryTimer ??
    {
      set(callback: () => void, delay: number) {
        const timer = setTimeout(callback, delay);
        return { cancel: () => clearTimeout(timer) };
      },
    };
  const ownedSource: CommandSource = { kind: 'internal', via: 'airplay-boot' };
  log.event('airplay_policy', {
    policy: 'connection-strategies-v1',
    default: 'melofon',
  });
  const runtimes = new Map<string, Runtime>();
  const canControl = (out: Output) =>
    outputPlayerId(out) === null ||
    outputPlayerId(out) === (deps.playerId ?? 1);
  const requireControl = (out: Output) => {
    if (!canControl(out)) {
      throw new SpeakerError(
        'speaker_busy',
        'Speaker belongs to another player',
      );
    }
  };
  const epochs = new Map<string, Epoch>();
  const generations = new Map<string, number>();
  const grants = new Map<string, Grant>();
  const resuming = new Map<string, ResumeWork>();
  const resumeLanes = new Map<string, ReturnType<typeof createCommandLane>>();
  const preparing = new Map<
    string,
    { controller: AbortController; grant: Grant; host: string; port?: number }
  >();
  const retiring = new Map<string, Promise<boolean>>();
  const blocked = new Set<string>();
  // One fixed-player input lifetime, independent of attachment membership.
  type StreamOwner = {
    sink: AirplayPlaybackStream;
    entry: number | null;
    generation: number;
    playing: boolean;
    reset?: Promise<void>;
    segment: bigint;
    cutoff?: AirplayCancelResult;
    sourceStarted: boolean;
    drained?: boolean;
    sourceOperations: ReturnType<typeof createOperationScope>;
    mapping?: TimelineSource;
    admitted?: boolean;
    idleAt?: number;
  };
  let stream: StreamOwner | null = null;
  let streamClosing: Promise<void> | undefined;
  let source: {
    stream: StreamOwner;
    reader: ReturnType<typeof createPlaybackReader>;
  } | null = null;
  const pairings = new Map<string, PairingWork>();
  const forceRelease = new Set<string>();
  let closed = false, running = false, rerun = false, collecting = false;
  let streamBlocked = false;
  let intent: 'play' | 'pause' | 'stop' = playback.playerView().state;
  let intentEpoch = 0;
  let lease: {
    intent: number;
    outputs: Map<string, { generation: number; authority(): boolean }>;
  } | null = null;
  const leaseEntry = (id: string, generation: number) => ({
    generation,
    authority: outputAuthority(outputs, id, { endpoint: false }),
  });
  const leasedGeneration = (id: string) => {
    const entry = lease?.outputs.get(id);
    return entry?.authority() ? entry.generation : undefined;
  };
  let seenPlayback = playback.lastCommand();
  let seenOutputs = outputs.lastCommand();
  const startupIds = playback.playerView().state === 'play'
    ? outputs.list().filter((o) => o.selected).map((o) => o.id)
    : [];
  let startup = true;
  let policyRevision = 0;
  let policyReady = deps.state === undefined ||
    deps.retryBackoffMs !== undefined;
  let backoff: number[] | null = deps.retryBackoffMs ?? parseRetryBackoff(null);

  const publishPairing = (id: string, work: PairingWork) => {
    devices.sessionChanged(id, {
      connection: 'disconnected',
      authentication:
        work.view.state === 'awaiting_pin' || work.view.state === 'pairing'
          ? 'pin_required'
          : 'none',
      pairing: structuredClone(work.view),
    });
  };
  const endPairing = (
    id: string,
    work: PairingWork,
    state: SpeakerPairingView['state'],
    code?: string,
    idle = false,
  ) => {
    if (pairings.get(id) !== work || work.controller.signal.aborted) {
      return work.release;
    }
    // A terminal cleanup view may publish while close is joining, but can
    // never overwrite a successor endpoint/membership/challenge.
    const publish = work.authority();
    work.view = {
      state,
      saved: state === 'complete' && outputs.lifetime(id).adopted,
      ...(code
        ? { error: { code, message: 'Speaker pairing did not complete' } }
        : {}),
    };
    const transport = work.transport;
    work.transport = undefined;
    if (transport) {
      // Install the barrier before abort or publication can synchronously
      // reenter admission. Every finisher of this attempt joins its close.
      const closing = Promise.resolve().then(() => transport.close()).then(
        () => true,
        () => {
          blocked.add(id);
          return false;
        },
      );
      work.release = closing;
      retiring.set(id, closing);
      void closing.then(() => {
        if (retiring.get(id) === closing) retiring.delete(id);
        reconcile();
      });
    }
    work.controller.abort();
    clearTimeout(work.timer);
    if (publish) {
      if (state === 'complete') {
        outputs.update(id, { needsAuthKey: false }, ownedSource);
      }
      if (idle) {
        devices.sessionChanged(id, {
          connection: 'disconnected',
          authentication: 'none',
        });
      } else publishPairing(id, work);
    }
    return work.release;
  };
  const finishPairing = (
    id: string,
    work: PairingWork,
    state: SpeakerPairingView['state'],
    code?: string,
  ) => {
    if (!work.commit || state === 'complete') {
      return endPairing(id, work, state, code);
    }
    // An automatic interruption (timeout, Stop, forget, shutdown) must not
    // publish cancellation once the credential commit owns the result.
    return work.interruption ??= work.commit.then((result) =>
      result.ok
        ? endPairing(id, work, 'complete')
        : endPairing(id, work, state, code)
    );
  };
  const hasPairing = (id: string) => {
    // Authority can expire while COMMIT still owns the attempt and transport.
    // Admission must wait for that owner, then for the retirement barrier.
    const work = pairings.get(id);
    return !!work && !work.controller.signal.aborted;
  };
  const cancelPairing = (id: string) => {
    const work = pairings.get(id);
    // Terminal work is no longer an active attempt. The caller can join the
    // existing retirement, without attaching to a settled credential commit.
    if (work && !work.controller.signal.aborted) {
      return finishPairing(id, work, 'cancelled');
    }
  };
  const cancelPairings = () => [...pairings.keys()].map(cancelPairing);
  // Reservation, receipt flags and timeout have one lifetime. Identity guards
  // keep a stale async exit from releasing a later challenge's attempt.
  const releasePin = (runtime: Runtime, work = runtime.pin) => {
    if (!work || runtime.pin !== work) return;
    clearTimeout(work.timer);
    runtime.pin = undefined;
  };

  const epoch = (id: string) => {
    let e = epochs.get(id);
    if (!e) {
      e = { generation: 0, attempts: 0, failed: false, contentError: false };
      epochs.set(id, e);
    }
    return e;
  };
  const cancelResume = (id: string, work = resuming.get(id)) => {
    if (!work) return;
    if (resuming.get(id) === work) resuming.delete(id);
    work.command.cancel();
  };
  const cancelRetry = (id: string) => {
    const e = epoch(id);
    e.timer?.cancel();
    e.timer = undefined;
    if (grants.get(id)?.kind === 'retry') grants.delete(id);
    if (preparing.get(id)?.grant.kind === 'retry') {
      preparing.get(id)!.controller.abort();
    }
    if (resuming.get(id)?.grant?.kind === 'retry') cancelResume(id);
  };
  const revoke = (id: string) => {
    const runtime = runtimes.get(id);
    if (runtime) releasePin(runtime);
    cancelResume(id);
    preparing.get(id)?.controller.abort();
    preparing.delete(id);
    cancelRetry(id);
    grants.delete(id);
    epoch(id).generation++;
    lease?.outputs.delete(id);
  };
  const grant = (id: string, kind: Grant['kind']) => {
    grants.set(id, {
      epoch: epoch(id).generation,
      kind,
      authority: outputAuthority(outputs, id),
    });
  };
  const resetDemand = (id: string) => {
    const resumeAuthority = lease?.intent === intentEpoch &&
      intent === 'play' &&
      [...lease.outputs.values()].some((entry) => entry.authority());
    revoke(id);
    const e = epoch(id);
    e.attempts = 0;
    e.failed = false;
    e.contentError = false;
    if (intent === 'play') grant(id, 'explicit');
    if (resumeAuthority && lease) {
      lease.outputs.set(id, leaseEntry(id, e.generation));
    }
  };
  const consumeCommands = () => {
    const p = playback.lastCommand();
    const o = outputs.lastCommand();
    // Mark BOTH seen before any mutation can synchronously reenter notify.
    const newP = p !== seenPlayback, newO = o !== seenOutputs;
    seenPlayback = p;
    seenOutputs = o;
    if (newP && p) {
      if (p.queueCleared || p.kind === 'stop') {
        for (const id of runtimes.keys()) forceRelease.add(id);
      }
      if (p.source !== ownedSource && p.intent !== 'none') {
        for (const id of pairings.keys()) cancelPairing(id);
        intent = p.intent;
        intentEpoch++;
        lease = null;
        if (intent === 'play') {
          for (const out of outputs.list()) {
            if (out.type === 'AirPlay' && out.selected) resetDemand(out.id);
          }
        } else for (const id of epochs.keys()) revoke(id);
      }
    }
    if (newO && o) {
      if (o.kind === 'unregister') {
        for (const id of epochs.keys()) if (!outputs.get(id)) revoke(id);
      }
      if (o.selection) {
        for (const request of o.selection) {
          cancelPairing(request.id);
          if (request.selected && outputs.get(request.id)?.selected) {
            resetDemand(request.id);
          } else revoke(request.id);
        }
      }
    }
  };
  const usable = () =>
    [...runtimes.entries()].some(([id, r]) =>
      r.connected && r.transport && outputs.get(id)?.selected
    );
  const pauseWithoutPeer = () => {
    if (
      intent !== 'play' || playback.playerView().state !== 'play' || usable()
    ) return;
    lease = {
      intent: intentEpoch,
      outputs: new Map(
        [...epochs].filter(([id]) => outputs.get(id)?.selected).map((
          [id, value],
        ) => [id, leaseEntry(id, value.generation)]),
      ),
    };
    playback.pause(ownedSource);
  };
  const resume = (out: Output, permission?: Grant, r?: Runtime) => {
    const id = out.id;
    if (resuming.has(id)) return;
    const authority = lease;
    const demand = intentEpoch, generation = epoch(id).generation;
    const incarnation = outputs.revision(id);
    const membershipCurrent = outputAuthority(outputs, id);
    const session = r?.session, transport = r?.transport;
    let lane = resumeLanes.get(id);
    if (!lane) resumeLanes.set(id, lane = createCommandLane());
    const command = lane.submit();
    const work: ResumeWork = {
      command,
      grant: permission,
      runtime: r,
      isCurrent() {
        const row = outputs.get(id);
        return resuming.get(id) === work && command.isCurrent() &&
          !closed && intent === 'play' && intentEpoch === demand &&
          epoch(id).generation === generation &&
          outputs.revision(id) === incarnation && membershipCurrent() &&
          row?.selected === true && row.type === out.type &&
          row.host === out.host && row.port === out.port &&
          !blocked.has(id) && !retiring.has(id) &&
          (permission
            ? grants.get(id) === permission &&
              (permission.kind !== 'retry' || policyReady && backoff !== null)
            : r !== undefined && runtimes.get(id) === r &&
              r.session === session &&
              r.transport === transport && r.connected);
      },
    };
    resuming.set(id, work);
    let retry = false;
    void operations.run(async ({ signal }) => {
      const abort = () => cancelResume(id, work);
      signal.addEventListener('abort', abort, { once: true });
      try {
        await playback.play(ownedSource, {
          signal: command.signal,
          isCurrent: work.isCurrent,
        });
        consumeCommands();
        const view = playback.playerView();
        if (!work.isCurrent() || view.state !== 'play' || !view.current) return;
        if (lease === authority) lease = null;
        if (r) {
          requestPump(id, r);
        }
      } catch (error) {
        if (!work.isCurrent()) return;
        // This exact attempt is spent. Reconciliation cannot reuse its grant;
        // only the finite retry scheduler may authorize another preparation.
        if (permission && grants.get(id) === permission) grants.delete(id);
        epoch(id).failed = true;
        retry = true;
        if (r) {
          void retire(id, r, 'failed');
          devices.sessionChanged(id, {
            connection: 'failed',
            authentication: 'none',
            error: {
              code: 'transport_failed',
              message: 'Speaker could not resume playback',
            },
          });
        }
        log.event('preparation_error', { output: id, error });
      } finally {
        signal.removeEventListener('abort', abort);
        if (resuming.get(id) === work) resuming.delete(id);
        if (
          // Retirement cancels this attempt, not the unchanged playback demand.
          retry && intentEpoch === demand &&
          epoch(id).generation === generation
        ) scheduleRetry(id);
        reconcile();
      }
    });
  };
  const cancelPump = () => {
    if (source) {
      source.reader.cancel();
      source = null;
    }
  };
  const cancelHold = (r: Runtime) => {
    if (r.holdTimer !== undefined) clearTimeout(r.holdTimer);
    r.holdTimer = undefined;
    r.deadline = undefined;
    r.held = false;
  };

  const pumpCurrent = () => {
    const owner = stream, view = playback.playerView();
    if (
      closed || streamBlocked || !owner || owner.reset || streamClosing ||
      !usable() || view.state !== 'play' || !view.current || source ||
      !capacityCurrent()()
    ) return;
    const sourceLease = playback.openSource(view.current.id, view.generation);
    if (!sourceLease) return;
    const streamCurrent = capacityCurrent();
    const nativeEpoch = owner.sink.epoch;
    if (nativeEpoch === null) {
      throw new Error('Connected AirPlay stream has no epoch');
    }
    owner.sourceStarted = true;
    owner.admitted = false;
    const failed = (error: unknown) => {
      if (!closed && stream === owner && owner.sink.epoch === nativeEpoch) {
        for (const [id, r] of [...runtimes]) {
          sessionFailed(id, r, 'source transport', error);
        }
      }
    };
    const reader = createPlaybackReader({
      playback,
      sources,
      sink: owner.sink,
      streamId: owner.sink.id!,
      epoch: nativeEpoch,
      initial: { source: sourceLease, entry: view.current },
      current: () =>
        !closed && stream === owner && streamCurrent() &&
        owner.sink.epoch === nativeEpoch,
      segment: () => ++owner.segment,
      crossfadeFrames: () =>
        crossfadeFrames(
          deps.crossfadeMs?.() ?? playback.playerView().crossfadeMs,
        ),
      crossfadeObserved: deps.crossfadeObserved,
      crossfadeWaiting: deps.crossfadeWaiting,
      async inputWindow(sources) {
        const captured = performance.now();
        let ahead = 0n;
        for (const mapping of sources) {
          const source = await owner.sink.source(nativeEpoch, mapping.source);
          if (source) ahead += source.acceptedFrames - source.fedFrames;
        }
        // Native feeds one 352-frame packet per tick. Keep that quantum in
        // reserve; only spend already queued PCM while preparing a fade head.
        return captured +
          Number(ahead > 352n ? ahead - 352n : 0n) * 1000 / 44100;
      },
      mapping(lease, mapping) {
        if (playback.sourcePlanView().playing === lease) {
          owner.mapping = mapping;
        }
      },
      admitted() {
        owner.admitted = true;
      },
      inputObserved(phase, read, bytes) {
        if (!DEBUG || read.entry.facts.kind !== 'song') return;
        log.event(phase === 'first' ? 'pump_first' : 'pump_end', {
          player: deps.playerId ?? 1,
          generation: read.source.generation,
          path: read.entry.facts.song.path,
          bytes,
        });
      },
      songWaits: {
        clock: deps.waitClock,
        waiting: (facts) =>
          log.event('song_waiting', { player: deps.playerId ?? 1, ...facts }),
        over: (facts) =>
          log.event('song_wait_over', { player: deps.playerId ?? 1, ...facts }),
      },
      transportFailed: failed,
      contentFailed(entry, error) {
        if (entry.facts.kind === 'web') return;
        log.event('content_failed', {
          player: deps.playerId ?? 1,
          generation: view.generation,
          error,
        });
        lease = null;
        for (const out of outputs.list()) {
          if (out.type !== 'AirPlay' || !out.selected) continue;
          epoch(out.id).contentError = true;
          revoke(out.id);
          devices.sessionChanged(out.id, {
            connection: 'failed',
            authentication: 'none',
            error: {
              code: 'content_failed',
              message: 'Audio source could not be decoded',
            },
          });
        }
        for (const [id, r] of [...runtimes]) void retire(id, r, 'content');
      },
      retirementFailed(error) {
        if (!closed && !streamClosing) {
          streamBlocked = true;
          log.event('retirement_failed', { player: deps.playerId ?? 1, error });
        }
      },
      sourceCleanupFailed(entry, error) {
        log.event('media_failed', {
          operation: 'source-cleanup',
          path: String(entry.id),
          error,
        });
      },
    });
    source = { stream: owner, reader };
    void operations.run(() =>
      owner.sourceOperations.run(async ({ signal }) => {
        const cancel = () => reader.cancel();
        signal.addEventListener('abort', cancel, { once: true });
        // Reader ownership spans input EOF, all completion receipts and their ACKs.
        // Its close is admitted now, not discovered after stream destruction.
        await reader.settled;
        signal.removeEventListener('abort', cancel);
      })
    ).catch(failed);
  };
  const drainPumps = () => {
    if (closed || collecting || retiring.size || streamBlocked) return;
    pumpCurrent();
  };
  const requestPump = (_id: string, r: Runtime) => {
    const view = playback.playerView();
    r.entry = view.current?.id ?? null;
    r.playbackGeneration = view.generation;
    drainPumps();
  };
  const cancelStream = (
    owner: StreamOwner,
    playing: boolean,
    mapping?: TimelineSource,
    stop = false,
    commit?: Parameters<
      NonNullable<Parameters<Playback['attachSink']>[0]>['cutoff']
    >[2],
  ) => {
    const epoch = owner.sink.epoch;
    if (epoch === null) throw new Error('Started AirPlay source has no epoch');
    // Native cancellation advances the epoch before the first await and owns
    // local reset plus every attachment's FLUSH/destruction readiness barrier.
    const previous = owner.reset;
    const cancellation = operations.run(async () => {
      const retiring = [...runtimes].flatMap(([id, r]) => {
        if (!r.transport) return [];
        const choice = outputs.get(id)?.connectionStrategy ?? r.strategy;
        const retire = stop || forceRelease.has(id) ||
          (!playing
            ? CONNECTION_STRATEGIES[choice].idle === 'retire'
            : CONNECTION_STRATEGIES[choice].discontinuity === 'retire');
        return retire ? [r.transport] : [];
      });
      const pending = mapping
        ? owner.sink.cancelSource(epoch, mapping.source, retiring, commit)
        : owner.sink.cancel(epoch, retiring);
      owner.sourceStarted = false;
      owner.drained = false;
      const result = await pending;
      if (result.status === 'failed') throw new Error('AirPlay cancel failed');
      if (closed || stream !== owner) return;
      // The source transition was committed above. Keep its exact cutoff for
      // later timeline projection; this is not yet a public media bookmark.
      if (!owner.cutoff || owner.cutoff.epoch < result.epoch) {
        owner.cutoff = result;
      }
      await owner.sink.ackCancel(result.epoch);
    });
    // Fence the new command immediately, but retain every older cancel/ack in
    // the release barrier. A superseding fast cancel cannot close the lazy
    // owner while an older retirement is still settling its retained receipt.
    const resetting = Promise.all([previous, cancellation]).then(() => {})
      .catch((error) => {
        streamBlocked = true;
        log.event('retirement_failed', { player: deps.playerId ?? 1, error });
      })
      .finally(() => {
        if (owner.reset === resetting) owner.reset = undefined;
        reconcile();
      });
    owner.reset = resetting;
    return cancellation;
  };
  const syncStream = (view: View) => {
    const owner = stream;
    if (!owner || streamClosing) return;
    const playing = view.state === 'play' && view.current !== null;
    const entry = view.current?.id ?? null;
    if (
      owner.entry === entry && owner.generation === view.generation &&
      owner.playing === playing
    ) return;
    owner.entry = entry;
    owner.generation = view.generation;
    owner.playing = playing;
    if (playing) owner.idleAt = undefined;
    else owner.idleAt ??= performance.now();
    const primary = playback.sourcePlanView().playing;
    const natural = primary && source?.stream === owner
      ? source.reader.mapping(primary)
      : undefined;
    if (playing && natural) {
      owner.mapping = natural;
      // Natural publication is not a seek, including repeat-single on the same
      // occurrence. Keep every attachment and the already-admitted future input.
      for (const r of runtimes.values()) {
        r.entry = entry;
        r.playbackGeneration = view.generation;
      }
      return;
    }
    // Natural exhaustion has already ended and presented the final source.
    // Retire attachments without cancel/reset: completion observations remain
    // owned until the reader has acknowledged them and joined its cleanup.
    const drained = view.state !== 'play' && source?.stream === owner &&
      source.reader.drained;
    if (drained) {
      owner.sourceStarted = false;
      owner.drained = true;
    }
    cancelPump();
    // A core cutoff already fenced this source before intent publication.
    if (!owner.sourceStarted && !(playing && owner.drained)) return;
    void cancelStream(owner, playing).catch(() => {});
  };
  const releaseStream = () => {
    if (!stream || streamClosing) return streamClosing;
    const owner = stream;
    cancelPump();
    // Fence pending native completion before joining its source, but keep sink
    // admission open for that source's finally-owned receipt ACK. The same C1
    // scope covers older sources still unwinding after a newer incarnation.
    if (owner.sourceStarted) {
      void cancelStream(owner, false, undefined, true).catch(() => {});
    }
    const sourcesSettled = owner.sourceOperations.close();
    streamClosing = Promise.all([sourcesSettled, owner.reset]).then(() =>
      owner.sink.close()
    ).then(() => {
      if (stream === owner) stream = null;
    }).catch((error) => {
      streamBlocked = true;
      log.event('retirement_failed', { player: deps.playerId ?? 1, error });
      throw error;
    });
    void streamClosing.then(() => {
      streamClosing = undefined;
      reconcile();
    }, () => {});
    return streamClosing;
  };
  const retire = (id: string, r: Runtime, reason: string): Promise<boolean> => {
    const existing = retiring.get(id);
    if (existing) return existing;
    if (resuming.get(id)?.runtime === r) cancelResume(id);
    const t = r.transport;
    cancelHold(r);
    releasePin(r);
    r.session++;
    r.connected = false;
    r.transport = null;
    runtimes.delete(id);
    if (reason !== 'failed' && reason !== 'content') {
      devices.sessionChanged(id, {
        connection: 'disconnected',
        authentication: r.authentication,
      }, r.authority);
    }
    if (!t) {
      // A runtime can be awaiting credential acquisition before publication.
      // Its removal still has to replan the current intent's pending grant.
      reconcile();
      return Promise.resolve(true);
    }
    log.event('session_retire', {
      output: id,
      generation: r.session - 1,
      reason,
    });
    const close = (async () => {
      try {
        await t.send({ cmd: 'teardown' }).catch(() => {});
        await t.close();
        log.event('session_retired', { output: id, generation: r.session - 1 });
        return true;
      } catch (error) {
        streamBlocked = true;
        blocked.add(id);
        grants.delete(id);
        cancelRetry(id);
        devices.sessionChanged(id, {
          connection: 'failed',
          authentication: 'none',
          error: {
            code: 'retirement_failed',
            message: 'Speaker session could not be released',
          },
        }, r.authority);
        log.event('retirement_failed', {
          output: id,
          generation: r.session - 1,
          error,
        });
        return false;
      }
    })();
    retiring.set(id, close);
    void close.then(() => {
      retiring.delete(id);
      if (closed) return;
      reconcile();
      drainPumps();
    });
    return close;
  };
  const scheduleRetry = (id: string) => {
    const e = epoch(id), out = outputs.get(id);
    if (
      closed || !policyReady || backoff === null || blocked.has(id) ||
      e.contentError || e.timer !== undefined || grants.has(id) ||
      !out?.selected || !out.host || intent !== 'play' ||
      (playback.playerView().state !== 'play' &&
        (!lease || lease.intent !== intentEpoch))
    ) return;
    if (e.attempts >= backoff.length) {
      log.event('retry_exhausted', { output: id, attempts: e.attempts });
      return;
    }
    const wait = backoff[e.attempts++], generation = e.generation;
    const authority = outputAuthority(outputs, id, { endpoint: false });
    log.event('retry_scheduled', {
      output: id,
      generation,
      attempt: e.attempts,
      limit: backoff.length,
      waitMs: wait,
    });
    e.timer = retryTimer.set(() => {
      e.timer = undefined;
      if (
        closed || !authority() || e.generation !== generation ||
        backoff === null ||
        !outputs.get(id)?.selected || intent !== 'play' || blocked.has(id)
      ) return;
      grant(id, 'retry');
      reconcile();
    }, wait);
  };
  const sessionFailed = (
    id: string,
    r: Runtime,
    why: string,
    error?: unknown,
  ) => {
    if (runtimes.get(id) !== r) return;
    log.event('session_failed', {
      output: id,
      generation: r.session,
      reason: why,
      error,
    });
    const e = epoch(id);
    e.failed = true;
    void retire(id, r, 'failed');
    devices.sessionChanged(id, {
      connection: 'failed',
      authentication: 'none',
      error: { code: 'transport_failed', message: 'Speaker connection failed' },
    });
    pauseWithoutPeer();
    if (intent === 'play') scheduleRetry(id);
  };
  // A reset of the stream drops a session which is still connecting. Unless it
  // is replaced, its speaker stays silent and every song waits for it to end.
  const sessionDropped = (id: string, r: Runtime) => {
    if (runtimes.get(id) !== r || r.authentication !== 'none') return;
    if (intent === 'play') grant(id, 'planned');
    void retire(id, r, 'dropped while connecting');
  };
  const spawnSession = (out: Output) => {
    if (resuming.has(out.id) || streamClosing || streamBlocked) return;
    const id = out.id, e = epoch(id), permission = grants.get(id);
    if (
      !permission || !permission.authority() ||
      permission.epoch !== e.generation || blocked.has(id) ||
      retiring.has(id) || !out.selected || !out.host
    ) return;
    if (
      permission.kind === 'retry' &&
      (backoff === null || !policyReady || intent !== 'play')
    ) {
      grants.delete(id);
      return;
    }
    let view = playback.playerView();
    if (view.state !== 'play') {
      if (
        permission.kind === 'planned' || !lease ||
        lease.intent !== intentEpoch ||
        leasedGeneration(id) !== e.generation || intent !== 'play'
      ) return;
      resume(out, permission);
      return;
    }
    if (!view.current) return;
    if (preparing.has(id)) return;
    const controller = new AbortController();
    const authority = outputAuthority(outputs, id);
    const streamCurrent = capacityCurrent();
    const work = {
      controller,
      grant: permission,
      host: out.host,
      port: out.port,
    };
    preparing.set(id, work);
    const owner = stream ??= {
      sink: devices.createStream(deps.capacity),
      entry: view.current.id,
      generation: view.generation,
      playing: true,
      segment: 0n,
      sourceStarted: false,
      sourceOperations: createOperationScope('AirPlay stream sources'),
    };
    let activated: Runtime | undefined;
    const current = () => {
      const row = outputs.get(id);
      return !closed && !controller.signal.aborted && authority() &&
        streamCurrent() &&
        permission.epoch === epoch(id).generation &&
        row?.selected === true && intent === 'play' &&
        (playback.playerView().state === 'play' ||
          // A receiver challenge induces an internal pause, not revoked user
          // demand. Its admitted activation must survive through auth/resume.
          activated !== undefined && lease?.intent === intentEpoch &&
            leasedGeneration(id) === e.generation &&
            (activated.authentication !== 'none' ||
              resuming.get(id)?.runtime === activated)) &&
        (activated
          ? runtimes.get(id) === activated && activated.session === session
          : grants.get(id) === permission) &&
        !blocked.has(id) && !retiring.has(id);
    };
    let session = 0;
    void operations.run(async ({ signal }) => {
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      try {
        const prepared = await devices.protocol.prepare({
          id,
          capacity: deps.capacity,
          stream: owner.sink,
          targetRevision: devices.admission.describe(id).targetRevision,
          signal: controller.signal,
          isCurrent: current,
        });
        if (preparing.get(id) !== work || !current()) return;
        view = playback.playerView();
        const coverEntry = view.current;
        const profile = prepared.ok ? devices.protocol.facts(id) : null;
        const wanted = profile?.wantedMetadata ?? 0;
        const cover = coverEntry && queueCover(coverEntry);
        const image = deps.artwork && (wanted & RAOP_MD_ARTWORK) && cover
          ? await deps.artwork.cachedCover(cover).catch(() => null)
          : null;
        if (preparing.get(id) !== work || !current()) return;
        preparing.delete(id);
        grants.delete(id);
        if (!prepared.ok) {
          e.failed = true;
          devices.sessionChanged(id, {
            connection: 'disconnected',
            authentication: 'none',
          });
          log.event('preparation_failed', {
            output: id,
            error: prepared.error,
          });
          pauseWithoutPeer();
          scheduleRetry(id);
          return;
        }
        const latestOut = outputs.get(id)!;
        view = playback.playerView();
        if (!view.current) return;
        const display = queueDisplay(view.current);
        const artwork = coverEntry?.id === view.current.id && image &&
            (image.format === 'image/png' || image.format === 'image/jpeg')
          ? { format: image.format, bytes: image.bytes } as const
          : undefined;
        e.failed = false;
        session = (generations.get(id) ?? 0) + 1;
        generations.set(id, session);
        const r: Runtime = {
          authority,
          transport: null,
          activationCurrent: current,
          session,
          connected: false,
          authentication: 'none',
          // Retain queue identity for same-entry seeks before CONNECTED is
          // polled. Entry changes during the handshake still absorb the latest
          // item when the connecting generation starts its first pump.
          entry: view.current.id,
          playbackGeneration: view.generation,
          strategy: latestOut.connectionStrategy,
          host: latestOut.host!,
          port: latestOut.port ?? 7000,
          volume: latestOut.volume,
          held: false,
        };
        runtimes.set(id, r);
        activated = r;
        const own = () =>
          !closed && authority() && runtimes.get(id) === r &&
          r.session === session &&
          r.transport !== null;
        const activationFailed = (why: string, error: unknown) => {
          if (runtimes.get(id) !== r) return;
          if (!current()) {
            // Superseding intent revokes the captured activation authority. It
            // is not a receiver failure and cannot pause or spend output retries.
            // Retire the obsolete runtime before reconciling the current grant.
            void retire(id, r, 'superseded activation');
            return;
          }
          sessionFailed(id, r, why, error);
        };
        try {
          log.event('session_start', {
            output: id,
            generation: session,
            strategy: r.strategy,
            grant: permission.kind,
          });
          const result = await devices.protocol.activate(prepared.value, {
            volume: r.volume,
            positionMs: wanted ? view.itemProgressMs : 0,
            lengthMs: view.itemLengthMs,
            title: view.current.facts.kind === 'web'
              ? view.current.facts.streamTitle ?? display.title ?? ''
              : display.title ?? '',
            artist: display.artistName ?? '',
            ...(wanted
              ? {
                startup: {
                  album: queueAlbum(view.current) ?? '',
                  artwork: wanted & RAOP_MD_ARTWORK
                    ? artwork ?? startupPlaceholder()
                    : undefined,
                },
              }
              : {}),
          }, {
            publish(transport) {
              r.transport = transport;
              devices.sessionChanged(id, {
                connection: 'connecting',
                authentication: 'none',
              });
            },
            onEvent({ event, value }) {
              if (!own()) {
                return;
              }
              const pin = r.pin;
              if (event === 'credential' && value === 'saved') {
                if (pin?.current()) pin.saved = true;
              }
              if (event === 'state' && value === 'stopped') {
                if (pin?.current()) pin.stopped = true;
              }
              if (pin?.current() && pin.saved && pin.stopped) {
                releasePin(r, pin);
                void controls.changeCredentials(id, async () => {}).catch(
                  () => {},
                );
                return;
              }
              if (event === 'state' && value === 'failed') {
                sessionFailed(id, r, 'helper event');
              } else if (event === 'state' && value === 'stopped') {
                sessionDropped(id, r);
              } else if (event === 'state' && value === 'password') {
                releasePin(r);
                r.connected = false;
                // The helper reports both challenges as `password`. Use the
                // prepared receiver facts for this attachment, not live DNS-SD.
                r.authentication = profile?.hasPassword
                  ? 'password_required'
                  : 'pin_required';
                // The stream owns input independently of this control session.
                // Healthy peers continue while this attachment authenticates;
                // capacity remains retained through eventual stream free.
                outputs.update(id, { needsAuthKey: true }, ownedSource);
                devices.sessionChanged(id, {
                  connection: 'connecting',
                  authentication: r.authentication,
                });
                pauseWithoutPeer();
              } else if (event === 'state' && value === 'connected') {
                releasePin(r);
                const wasConnected = r.connected;
                r.connected = true;
                devices.sessionChanged(id, {
                  connection: 'connected',
                  authentication: 'none',
                });
                if (outputs.get(id)?.needsAuthKey) {
                  outputs.update(id, { needsAuthKey: false }, ownedSource);
                }
                r.authentication = 'none';
                const latest = playback.playerView();
                if (
                  latest.state === 'pause' && lease?.intent === intentEpoch &&
                  leasedGeneration(id) === epoch(id).generation &&
                  intent === 'play'
                ) {
                  resume(outputs.get(id)!, undefined, r);
                  return;
                }
                if (!wasConnected && !r.held && latest.state === 'play') {
                  requestPump(id, r);
                }
                // Connected/FLUSH notifications never reset a demand's retry budget.
              }
            },
          });
          if (result.ok) r.activationCurrent = undefined;
          if (!result.ok && runtimes.get(id) === r) {
            activationFailed('activation', result.error);
          }
        } catch (error) {
          activationFailed('spawn', error);
        }
      } catch (error) {
        log.event('preparation_error', { output: id, error });
      } finally {
        signal.removeEventListener('abort', abort);
        if (preparing.get(id) === work) preparing.delete(id);
      }
    });
  };
  const idle = (
    id: string,
    r: Runtime,
    choice: ConnectionStrategy,
    enteredAt: number,
  ) => {
    // An internal no-audio pause retains the challenged control session so its
    // bounded native auth handshake can complete. Explicit Pause/Stop revokes
    // the lease and follows the normal retirement policy.
    if (
      (r.authentication !== 'none' || resuming.has(id)) && intent === 'play' &&
      (resuming.has(id) ||
        lease?.intent === intentEpoch &&
          leasedGeneration(id) === epoch(id).generation)
    ) return;
    r.strategy = choice;
    if (!r.transport || CONNECTION_STRATEGIES[choice].idle === 'retire') {
      void retire(id, r, 'idle');
      return;
    }
    if (r.held) return;
    r.held = true;
    r.deadline = enteredAt + HOLD_MS;
    if (runtimes.get(id) !== r || !r.held) return;
    const session = r.session;
    r.holdTimer = setTimeout(() => {
      if (
        !closed && runtimes.get(id) === r && r.session === session && r.held
      ) void retire(id, r, 'hold expiry');
    }, Math.max(0, r.deadline! - performance.now()));
  };
  const reconcilePass = () => {
    const enteredAt = performance.now();
    const view = playback.playerView(), snapshot = outputs.list();
    syncStream(view);
    const known = new Set(
      snapshot.filter((o) => o.type === 'AirPlay' && o.host).map((o) => o.id),
    );
    const retirements: [string, Runtime, string][] = [];
    const actions: (() => void)[] = [];
    for (const [id, work] of resuming) {
      if (!work.isCurrent()) revoke(id);
    }
    for (const [id, work] of preparing) {
      const row = outputs.get(id);
      if (
        !work.grant.authority() || !row || row.host !== work.host ||
        row.port !== work.port
      ) {
        // Preparation authority belongs to this endpoint, not just this id.
        revoke(id);
        devices.admission.describe(id);
      }
    }
    for (const [id, work] of pairings) {
      if (!work.controller.signal.aborted && !work.current()) {
        finishPairing(id, work, 'cancelled');
      }
    }
    if (startup) {
      startup = false;
      if (view.state === 'play' && intent === 'play') {
        for (const id of startupIds) {
          if (!grants.has(id)) grant(id, 'explicit');
        }
      }
    }
    for (const [id, r] of runtimes) {
      if (!known.has(id) || !r.authority()) {
        revoke(id);
        retirements.push([id, r, 'ownership or lifetime ended']);
      }
    }
    for (const out of snapshot) {
      if (!known.has(out.id)) continue;
      const id = out.id;
      if (hasPairing(id)) continue;
      epoch(id);
      const r = runtimes.get(id);
      if (blocked.has(id)) {
        grants.delete(id);
        continue;
      }
      if (!out.selected) {
        revoke(id);
        if (r) retirements.push([id, r, 'deselect']);
        continue;
      }
      if (forceRelease.delete(id)) {
        if (r) retirements.push([id, r, 'explicit release']);
        if (view.state === 'play' && intent === 'play') grant(id, 'explicit');
        continue;
      }
      if (r && (r.host !== out.host || r.port !== (out.port ?? 7000))) {
        if (intent === 'play' && view.state === 'play') grant(id, 'planned');
        retirements.push([id, r, 'address']);
        continue;
      }
      if (view.state !== 'play' || !view.current) {
        if (r) {
          // OwnTone may keep a current-null Stop transport; clear/deselect
          // were handled above and always release immediately.
          actions.push(() =>
            idle(id, r, out.connectionStrategy, stream?.idleAt ?? enteredAt)
          );
        } else if (grants.has(id)) {
          actions.push(() => spawnSession(outputs.get(id) ?? out));
        }
        continue;
      }
      if (!r) {
        actions.push(() => spawnSession(outputs.get(id) ?? out));
        continue;
      }
      // A guarded auth resume owns the transition through player.play's
      // synchronous notification. Its continuation binds the new source run;
      // reconciliation must not mistake that intermediate view for a seek.
      if (resuming.get(id)?.runtime === r) continue;
      if (r.activationCurrent && !r.activationCurrent()) {
        // An in-flight activation cannot absorb a newer grant: admission still
        // checks the old demand. Preserve the new grant and release the old
        // runtime before starting its replacement, for every strategy.
        retirements.push([id, r, 'superseded activation']);
        continue;
      }
      if (grants.get(id)?.kind === 'explicit') grants.delete(id);
      if (r.held) {
        actions.push(() => {
          cancelHold(r);
          r.strategy = out.connectionStrategy;
          if (r.connected) requestPump(id, r);
        });
      } else if (
        r.entry !== null && (r.connected || r.entry === view.current.id) &&
        (r.entry !== view.current.id ||
          r.playbackGeneration !== view.generation)
      ) {
        r.strategy = out.connectionStrategy; // Settings apply at transition.
        if (CONNECTION_STRATEGIES[r.strategy].discontinuity === 'retire') {
          grant(id, 'planned');
          retirements.push([
            id,
            r,
            r.entry !== view.current.id ? 'track' : 'seek',
          ]);
        } else if (r.connected) {
          actions.push(() => {
            requestPump(id, r);
          });
        }
      }
      actions.push(() => {
        if (runtimes.get(id) !== r || !r.transport) return;
        const row = outputs.get(id);
        if (!row) return;
        const v = row.volume;
        if (v !== r.volume) {
          r.volume = v;
          void operations.run(() =>
            r.transport!.send({ cmd: 'volume', volume: v }).catch((error) => {
              if (runtimes.get(id) === r) {
                sessionFailed(id, r, 'volume', error);
              }
            })
          );
        }
      });
    }
    // Complete snapshot's barriers FIRST, independent of iteration order.
    collecting = true;
    for (const [id, r, why] of retirements) {
      if (runtimes.get(id) === r) void retire(id, r, why);
    }
    for (const action of actions) {
      if (rerun || closed) break;
      action();
    }
    collecting = false;
    // Reconcile attachment demand before deciding the player stream is unused.
    // A planned replacement can outlive its retired attachment and must retain
    // the same stream/epoch even when cancellation ACK settles before close.
    if (
      !rerun && stream && !stream.reset && !streamClosing && !runtimes.size &&
      !preparing.size && !retiring.size
    ) {
      void releaseStream()?.catch(() => {});
    }
    drainPumps();
  };
  const reconcile = () => {
    if (closed) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        reconcilePass();
      } while (rerun && !closed);
    } finally {
      running = false;
    }
  };
  const applyPolicy = (value: string | null) => {
    backoff = parseRetryBackoff(value);
    policyReady = true;
    if (backoff === null) { for (const id of epochs.keys()) cancelRetry(id); }
    else for (const [id, e] of epochs) if (e.failed) scheduleRetry(id);
  };
  const unsubscribePolicy = deps.state && deps.retryBackoffMs === undefined
    ? deps.state.onChange((key, value) => {
      if (key !== AIRPLAY_RETRY_KEY) return;
      policyRevision++;
      applyPolicy(value);
      reconcile();
    })
    : undefined;
  if (deps.state && deps.retryBackoffMs === undefined) {
    const revision = policyRevision;
    void operations.run(async () => {
      try {
        const value = await deps.state!.get(AIRPLAY_RETRY_KEY);
        if (!closed && policyRevision === revision) applyPolicy(value);
      } catch (error) {
        if (closed || policyRevision !== revision) return;
        policyReady = true;
        backoff = null;
        log.event('retry_settings_failed', { error });
      }
    });
  }
  const unsubscribeCommands = outputs.onCommand((id, cmd) => {
    if (cmd.forget) {
      const pairing = cancelPairing(id);
      revoke(id);
      const runtime = runtimes.get(id);
      const retirement = runtime
        ? retire(id, runtime, 'forget')
        : pairing ?? retiring.get(id);
      return retirement?.then((ok) => {
        if (ok === false) throw new Error('Speaker retirement failed');
      });
    }
  });
  const unsubscribe = notify.subscribe((types, keys) => {
    if (
      deps.playerId !== undefined &&
      !types.some((type) =>
        !['player', 'queue', 'volume', 'options'].includes(type) ||
        !keys?.[type] || keys[type].includes(String(deps.playerId))
      )
    ) return;
    consumeCommands();
    reconcile();
  });
  if (startupIds.length) reconcile();
  const controls = {
    hasPairing,
    cancelPairing: (id: string): Promise<void> =>
      operations.run(async () => {
        const work = pairings.get(id);
        if (!work || work.controller.signal.aborted) return;
        // The commit claim and endPairing's abort are synchronous transitions
        // on this same work. Exactly one can acquire the still-active attempt.
        if (work.commit) {
          const result = await work.commit;
          if (!result.ok) throw result.error;
          await endPairing(id, work, 'complete');
          throw new PairingCompletedError();
        }
        if (
          await endPairing(id, work, 'cancelled', undefined, true) === false
        ) {
          throw new Error('Speaker session could not be released');
        }
      }),
    pair: (id: string): Promise<SpeakerPairingView> =>
      operations.run(async ({ signal }) => {
        consumeCommands();
        const out = outputs.get(id);
        if (!out) throw new SpeakerError('not_found', 'Speaker not found');
        requireControl(out);
        if (
          closed || blocked.has(id) || retiring.has(id) || runtimes.has(id) ||
          preparing.has(id) || hasPairing(id)
        ) {
          throw new SpeakerError('speaker_busy', 'Speaker is already in use');
        }
        const incarnation = outputs.revision(id);
        const authority = outputAuthority(outputs, id);
        const endpoint = JSON.stringify([out.type, out.host, out.port]);
        const work: PairingWork = {
          controller: new AbortController(),
          view: { state: 'preparing', saved: false },
          saved: false,
          stopped: false,
          authority: () => {
            const row = outputs.get(id);
            return pairings.get(id) === work &&
              !work.controller.signal.aborted &&
              outputs.revision(id) === incarnation && authority() && !!row &&
              JSON.stringify([row.type, row.host, row.port]) === endpoint;
          },
          current: () => !closed && work.authority(),
        };
        pairings.set(id, work);
        const abort = () => cancelPairing(id);
        signal.addEventListener('abort', abort, { once: true });
        let pending = false, settingsReady = false;
        let failure = 'pairing_unavailable';
        try {
          await (async () => {
            publishPairing(id, work);
            const seconds = deps.state
              ? await deps.state.getTyped('airplay.pairingSeconds') as number
              : 120;
            settingsReady = true;
            if (!work.current()) return;
            work.timer = setTimeout(
              () => finishPairing(id, work, 'failed', 'pairing_timeout'),
              seconds * 1000,
            );
            const prepared = await devices.protocol.prepare({
              id,
              targetRevision: devices.admission.describe(id).targetRevision,
              signal: work.controller.signal,
              isCurrent: work.current,
            });
            if (!work.current()) return;
            if (!prepared.ok || !devices.describe(id).abilities?.pin) {
              throw new SpeakerError(
                'pairing_unavailable',
                'Speaker cannot be prepared for PIN pairing',
              );
            }
            failure = 'pairing_failed';
            const result = await devices.protocol.activate(prepared.value, {
              probe: true,
              volume: 0,
              positionMs: 0,
              lengthMs: 0,
              title: '',
              artist: '',
            }, {
              publish: (transport) => {
                work.transport = transport;
              },
              onEvent({ event, value }) {
                if (!work.current()) return;
                if (event === 'credential' && value === 'unavailable') {
                  work.view = {
                    ...work.view,
                    error: {
                      code: 'credential_unavailable',
                      message: 'Pairing credential could not be saved',
                    },
                  };
                  publishPairing(id, work);
                }
                if (event === 'credential' && value === 'saved') {
                  work.saved = true;
                }
                if (event === 'credential' && value === 'cleared') {
                  work.saved = false;
                }
                if (event === 'state' && value === 'stopped') {
                  work.stopped = true;
                }
                if (work.saved && work.stopped) {
                  finishPairing(id, work, 'complete');
                } else if (event === 'state' && value === 'password') {
                  if (work.view.state === 'pairing') {
                    finishPairing(id, work, 'failed', 'pairing_rejected');
                  } else {
                    work.view = { state: 'awaiting_pin', saved: false };
                    outputs.update(id, { needsAuthKey: true }, ownedSource);
                    publishPairing(id, work);
                  }
                } else if (event === 'state' && value === 'failed') {
                  finishPairing(id, work, 'failed', 'pairing_failed');
                }
              },
            }, () => {
              if (
                !work.current() || work.commit || work.view.state !== 'pairing'
              ) {
                throw new SpeakerError(
                  'speaker_busy',
                  'Pairing result expired',
                );
              }
              const commit = Promise.withResolvers<PairingCommitResult>();
              work.commit = commit.promise;
              return (result) => {
                if (!result.ok) work.commit = undefined;
                commit.resolve(result);
              };
            });
            // Only a successfully activated operation transfers cleanup to its
            // event/timeout owner. Every other exit finishes in the same finally.
            pending = result.ok && work.current();
          })();
        } catch (error) {
          if (!settingsReady || error instanceof SpeakerError) throw error;
          throw new SpeakerError(
            'pairing_unavailable',
            'Speaker pairing is unavailable',
          );
        } finally {
          signal.removeEventListener('abort', abort);
          if (!pending) {
            const current = work.current();
            finishPairing(
              id,
              work,
              current ? 'failed' : 'cancelled',
              current ? failure : undefined,
            );
          }
        }
        return structuredClone(work.view);
      }),
    submitPin: (id: string, pin: string): Promise<SpeakerPairingView> =>
      operations.run(async () => {
        const work = pairings.get(id);
        if (
          !work?.current() || !work.transport ||
          work.view.state !== 'awaiting_pin'
        ) {
          // A current playback authentication challenge is the other entry path.
          // The same private receipt/recycle owner handles its result.
          const runtime = runtimes.get(id);
          if (
            runtime && runtime.authentication !== 'none' && runtime.transport &&
            !runtime.pin && intent === 'play' && outputs.get(id)?.selected
          ) {
            const demand = intentEpoch, generation = epoch(id).generation;
            const transport = runtime.transport, session = runtime.session;
            const attempt: RuntimePin = {
              saved: false,
              stopped: false,
              current: () =>
                !closed && runtime.authority() && runtime.pin === attempt &&
                runtimes.get(id) === runtime &&
                runtime.transport === transport &&
                runtime.session === session &&
                runtime.authentication !== 'none' &&
                intent === 'play' && outputs.get(id)?.selected === true &&
                intentEpoch === demand && epoch(id).generation === generation,
            };
            runtime.pin = attempt;
            let pending = false;
            try {
              const seconds = deps.state
                ? await deps.state.getTyped('airplay.pairingSeconds') as number
                : 120;
              if (!attempt.current()) {
                throw new SpeakerError(
                  'pairing_required',
                  'Speaker pairing has ended',
                );
              }
              attempt.timer = setTimeout(() => {
                if (attempt.current()) {
                  releasePin(runtime, attempt);
                  sessionFailed(id, runtime, 'pairing timeout');
                }
              }, seconds * 1000);
              try {
                await transport.send({ cmd: 'pin', pin });
              } catch {
                if (attempt.current()) {
                  sessionFailed(id, runtime, 'PIN submission');
                }
                throw new SpeakerError(
                  'pairing_unavailable',
                  'Speaker PIN could not be submitted',
                );
              }
              pending = attempt.current();
              return { state: 'pairing', saved: false };
            } finally {
              if (!pending) releasePin(runtime, attempt);
            }
          }
          throw new SpeakerError(
            'pairing_required',
            'Begin pairing and wait for the PIN prompt first',
          );
        }
        work.view = { state: 'pairing', saved: false };
        work.stopped = false;
        publishPairing(id, work);
        try {
          await work.transport.send({ cmd: 'pin', pin });
        } catch {
          finishPairing(id, work, 'failed', 'pairing_failed');
          throw new SpeakerError(
            'pairing_unavailable',
            'Speaker PIN could not be submitted',
          );
        }
        return structuredClone(work.view);
      }),
    changeCredentials: (id: string, save: () => Promise<void>) =>
      operations.run(async () => {
        consumeCommands();
        const pairing = cancelPairing(id);
        const out = outputs.get(id);
        if (closed || !out) throw new Error('Speaker lifecycle unavailable');
        requireControl(out);
        const authority = outputAuthority(outputs, id);
        const incarnation = outputs.revision(id), demand = intentEpoch;
        const view = playback.playerView();
        const authorized = out.selected && intent === 'play' &&
          (view.state === 'play' || lease?.intent === intentEpoch &&
              leasedGeneration(id) === epoch(id).generation);
        // Revoke immediately, before encryption/store awaits. A replacement is an
        // explicit credential operation, never a catalog update or a play intent.
        revoke(id);
        const generation = epoch(id).generation;
        if (authorized && lease?.intent === demand) {
          lease.outputs.set(id, leaseEntry(id, generation));
        }
        devices.admission.invalidate(id);
        const runtime = runtimes.get(id);
        const released = runtime
          ? retire(id, runtime, 'credentials')
          : pairing ?? retiring.get(id) ?? Promise.resolve(true);
        if (authorized) pauseWithoutPeer();
        await save();
        if (await released === false) {
          throw new Error('Speaker session could not be released');
        }
        consumeCommands();
        const current = outputs.get(id);
        if (
          !closed && authority() && authorized && current?.selected &&
          outputs.revision(id) === incarnation && current.host === out.host &&
          current.port === out.port && intent === 'play' &&
          intentEpoch === demand &&
          epoch(id).generation === generation &&
          (playback.playerView().state === 'play' ||
            lease?.intent === demand && leasedGeneration(id) === generation)
        ) {
          resetDemand(id);
          reconcile();
        }
      }),
    retry: (id: string) =>
      operations.run(async ({ signal }) => {
        consumeCommands();
        if (hasPairing(id)) {
          throw new SpeakerError(
            'speaker_busy',
            'Speaker pairing is in progress',
          );
        }
        const out = outputs.get(id);
        if (closed || !out || out.type !== 'AirPlay') return;
        requireControl(out);
        const authority = outputAuthority(outputs, id);
        const e = epoch(id), view = playback.playerView();
        const failedDemand = e.failed && out.selected && intent === 'play' &&
          (view.state === 'play' ||
            (lease?.intent === intentEpoch &&
              leasedGeneration(id) === e.generation));
        // Only the lifecycle owner can renew a demand or its resume lease.
        // Refreshing facts alone never creates either one.
        if (failedDemand) resetDemand(id);
        else if (preparing.has(id)) {
          preparing.get(id)!.controller.abort();
          preparing.delete(id);
        }
        devices.admission.invalidate(id);
        reconcile();
        if (failedDemand || preparing.has(id)) return;
        const revision = outputs.revision(id);
        // Catalog-only refresh: discard the permit, including on Pause/Stop.
        await devices.protocol.prepare({
          id,
          targetRevision: devices.admission.describe(id).targetRevision,
          refresh: true,
          signal,
          isCurrent: () =>
            !closed && authority() && outputs.get(id) !== null &&
            outputs.revision(id) === revision,
        });
      }),
    /** Close still joins the retirement of every attempt ended here. */
    cancel() {
      cancelPairings();
    },
    close() {
      if (closeWork) return closeWork;
      const completion = Promise.withResolvers<void>();
      closeWork = completion.promise;
      closed = true;
      const pairingCleanup = cancelPairings();
      for (const id of resuming.keys()) cancelResume(id);
      unsubscribe();
      if (typeof unsubscribeCommands === 'function') unsubscribeCommands();
      unsubscribePolicy?.();
      lease = null;
      grants.clear();
      for (const work of preparing.values()) work.controller.abort();
      preparing.clear();
      cancelPump();
      for (const id of epochs.keys()) cancelRetry(id);
      for (const [id, r] of [...runtimes]) {
        void retire(id, r, 'boot close');
      }
      // Admit the stream's final native fence before stopping boot admission.
      // Source cleanup and transport readiness stay joined before sink close.
      const releasing = releaseStream();
      const settled = operations.close();
      void releasing?.catch(() => {});
      void (async () => {
        // Starts can acquire a child while unwinding a canceled await. Join the
        // admitted work first, then its remaining retirements, not a snapshot
        // taken before those starts settle. Failed native close stays blocked.
        await settled;
        await Promise.all(pairingCleanup);
        await Promise.all(retiring.values());
        await releaseStream();
        await releasing;
        detachSink();
      })().then(() => completion.resolve(), completion.reject);
      return closeWork;
    },
  };
  return controls;
}
