// Engine control facade. Owns this engine's commands, source lifetime and
// persistence; app reports and aggregate now-playing delegate to the household
// report owner. Hats parse one command and encode the result, without keeping
// playback state, merging stores or emitting changes themselves.
//
// Commands:
//   reportPlaying / reportStopped      plane B session writes
//   play/pause/stop/toggle/next/       plane A engine writes
//   previous/seek/setVolume/setShuffle/setRepeat/setConsume
//   queueAdd/queueClear
// Views:
//   playerView()      engine only (HA/OwnTone media_player; stop ⇒ no current)
//   queueView()       this engine's queue (permanent occurrence ids)
//   nowPlayingView()  all B sessions + the engine's current when play/pause
import type { Library, SongRow } from './library.ts';
import type {
  NowPlaying,
  PlaybackReport,
  SessionPlaybackReport,
} from './nowplaying.ts';
import type { Sessions } from './sessions.ts';
import type { Notify } from './notify.ts';
import type { State } from './state.ts';
import {
  capturedResumePosition,
  type PodcastProgress,
  type ProgressCapture,
  type ProgressIdentity,
} from './podcast-progress.ts';
import {
  createProgressMovement,
  type ProgressMovementFacts,
} from './playback-progress.ts';
import {
  createPlaybackReports,
  type NowPlayingViewRow,
  type PlaybackReports,
  type ReportPlaying,
  type ServerNowPlayingRow,
} from './playback-reports.ts';
export type { NowPlayingViewRow, ReportPlaying } from './playback-reports.ts';
import { type Log, scopedLog } from './logging.ts';
import { createOperationScope } from './operations.ts';
import { abortable } from './net-address.ts';
import {
  createSourcePlanOwner,
  type PreparationState,
  type SourcePreparation,
} from './playback-source-plan.ts';
import { type CommandHandle, createCommandLane } from './command-authority.ts';
import { crossfadeFrames, validateCrossfadeMs } from './playback-mix.ts';
import {
  PlaybackError,
  QueueAddAnchorError,
  QueueConflictError,
  QueueLimitError,
} from './playback-errors.ts';
import type {
  PlaybackCapacity,
  PlaybackReservation,
} from './playback-capacity.ts';
import { logRestoreMissing, type ShuffleSettings } from './player.ts';
import {
  reconcilePlaybackSuccessor,
  type SuccessorPlan,
} from './playback-successor.ts';
import {
  createPlaybackTimeline,
  type TimelineCompletion,
  type TimelineCutoff,
  type TimelineProgress,
  type TimelineSource,
} from './playback-timeline.ts';
import {
  activationMedia,
  catalogMedia,
  createQueueResolver,
  type QueueAddReference,
  queueCapabilities,
  queueDuration,
  type QueueMedia,
  type QueueReference,
  type QueueSnapshot,
  resolvesAtActivation,
  type SourceMetadata,
} from './queue-source.ts';
import type {
  AdvanceResult,
  CommandSource,
  LastCommand,
  Outputs,
  PlaybackSource,
  Player,
  PlayerPersistence,
  PlayerStatus,
  QueueEntry,
  RepeatMode,
  RestoreSnapshot,
  SourceOutcome,
} from './player.ts';

/** A boot retains its own admission authority across asynchronous preparation.
 * Core checks it again immediately before committing the engine transition. */
export interface PlaybackAuthority {
  signal: AbortSignal;
  isCurrent(): boolean;
}

/** Injected sink control. Admission fences input synchronously; its immutable
 * source projection may settle after intent publication, never from a JS clock. */
export interface PlaybackSink {
  /** Fence future accepted input and join readiness; cutoff is immutable and
   * may arrive earlier. This is a deliberate reanchor, not pause intent. */
  reanchor?(
    source: TimelineSource,
    commit: (cutoff: TimelineCutoff) => void,
  ): Promise<void> | null;
  cutoff(
    source: TimelineSource,
    intent: 'pause' | 'stop',
    commit: (cutoff: TimelineCutoff) => void,
  ): Promise<void> | null;
}

export interface PlaybackRead {
  readonly source: PlaybackSource;
  readonly entry: QueueEntry;
}

/** Why a successor cannot be read: no command authorizes its preparation, or
 * it was superseded and nothing has changed since. */
export type SuccessorRefusal = 'unauthorized' | 'superseded';
export type NextSource =
  | { readonly status: 'read'; readonly read: PlaybackRead }
  /** Nothing follows. */
  | { readonly status: 'end' }
  /** A successor exists, but may not be prepared in the current state. */
  | { readonly status: 'unavailable'; readonly reason: SuccessorRefusal };

type PlannedOccurrence =
  | { kind: 'existing'; entryId: number; media: QueueMedia }
  | { kind: 'new'; offset: number; media: QueueMedia };
interface ActivationPlan {
  entry: PlannedOccurrence | undefined;
  items: PlannedOccurrence[];
  direction?: number;
  successor?: SuccessorPlan;
  /** 'entry' starts the occurrence it names, wherever edits put it. */
  traversal?: 'next' | 'previous' | 'entry';
}
const existingOccurrences = (
  entries: readonly QueueEntry[],
): PlannedOccurrence[] =>
  entries.map(({ id, ...media }) => ({ kind: 'existing', entryId: id, media }));
const newOccurrences = (media: QueueMedia[]): PlannedOccurrence[] =>
  media.map((item, offset) => ({ kind: 'new', offset, media: item }));
function additionActivation(
  addition: ReturnType<Player['planQueueAddition']>,
  opts: QueueAddOptions,
): ActivationPlan {
  const offsets = new Map(addition.added.map(({ id }, offset) => [id, offset]));
  const items = addition.items.map(
    function occurrence({ id, ...media }): PlannedOccurrence {
      const offset = offsets.get(id);
      return offset === undefined
        ? { kind: 'existing', entryId: id, media }
        : { kind: 'new', offset, media };
    },
  );
  const position = opts.playbackFromPosition;
  const index = opts.startPlaying && addition.added.length
    ? addition.items.findIndex(({ id }) => id === addition.added[0].id)
    : position !== undefined
    ? Math.min(Math.max(0, Math.trunc(position)), items.length - 1)
    : addition.currentIndex ?? 0;
  return { entry: items[index], items };
}
const existingActivation = (
  entries: readonly QueueEntry[],
  index: number,
  options: Pick<ActivationPlan, 'direction' | 'traversal'> = {},
): ActivationPlan => {
  const items = existingOccurrences(entries);
  return { entry: items[index], items, ...options };
};
const successorActivation = (plan: SuccessorPlan): ActivationPlan => ({
  ...existingActivation(
    plan.items,
    plan.items.findIndex((item) => item.id === plan.entryId),
  ),
  successor: plan,
});
type Activate = (added?: QueueEntry[]) => AdvanceResult | void;
type PrepareNew = (media: QueueMedia[]) => QueueMedia[];

function activationCandidates(
  player: Player,
  activation: ActivationPlan,
): PlannedOccurrence[] {
  const { entry, items, direction = 1, traversal } = activation;
  if (!entry) return [];
  const index = items.indexOf(entry);
  // Draft additions do not have public occurrence ids yet. A negative local
  // key lets them participate in fallback without impersonating an existing id.
  const key = (item: PlannedOccurrence) =>
    item.kind === 'existing' ? item.entryId : -item.offset - 1;
  const byId = new Map(items.map((item) => [key(item), item]));
  const fallback = player.activationFallback(
    [...byId.keys()],
    key(entry),
    direction,
    traversal === 'next',
  );
  if (fallback) return [entry, ...fallback.map((id) => byId.get(id)!)];
  return direction < 0
    ? items.slice(0, index + 1).reverse()
    : items.slice(index);
}

export interface QueueAddOptions {
  /** Core resolves destinations against the queue at the mutation boundary. */
  where?: 'end' | 'mix' | 'next' | { position: number } | {
    afterEntry: number;
  };
  /** Start the first added occurrence; legacy play/from options stay unchanged. */
  startPlaying?: boolean;
  expectedVersion?: number;
  position?: number;
  playbackFromPosition?: number;
  play?: boolean;
  clear?: boolean;
  shuffle?: boolean;
}

/** Detached queue and bookmark facts, never source ids, clocks or live leases. */
export interface QueueCopySnapshot {
  items: QueueMedia[];
  currentIndex: number | null;
  positionMs: number;
  repeat: RepeatMode;
  consume: boolean;
}

/** Position belongs to the source generation captured at admission. */
export interface QueueCopyCapture extends QueueCopySnapshot {
  position?: Promise<number | undefined>;
}

export interface QueueCopyOptions {
  mode: 'replace' | 'add';
  where?: 'end' | 'next' | { position: number };
  startPlaying?: boolean;
  expectedVersion?: number;
}

export interface PlaybackOptionsPatch {
  repeat?: RepeatMode;
  consume?: boolean;
  shuffle?: boolean;
  crossfadeMs?: number;
}

/** What somebody saw when they decided. Playback goes on to another entry
 * without a new version. */
export interface QueuePreconditions {
  expectedVersion?: number;
  /** Null: no entry is current. */
  expectedCurrentEntryId?: number | null;
}

type QueueMoveResult = { entry: QueueEntry; position: number };

export interface Playback {
  reportPlaying(report: ReportPlaying): Promise<void>;
  reportStopped(opts: { streamId: string }): Promise<void>;
  reportPlayback(report: PlaybackReport): Promise<boolean>;
  reportSessionPlayback(report: SessionPlaybackReport): Promise<boolean>;

  /** Mutating commands take an optional provenance source (plan
   * command-provenance): hats pass the request's peer/user-agent; omitted
   * means an internal driver (boot, retry, restore). Every mutation is
   * recorded as lastCommand and logged as one [cmd] line. */
  play(
    source?: CommandSource,
    authority?: PlaybackAuthority,
  ): void | Promise<void>;
  /** Start one queue entry from its beginning without reordering the queue. */
  playEntry(entryId: number, source?: CommandSource): void | Promise<void>;
  pause(source?: CommandSource): void | Promise<void>;
  stop(source?: CommandSource): void | Promise<void>;
  toggle(source?: CommandSource): void | Promise<void>;
  next(source?: CommandSource): void | Promise<void>;
  previous(source?: CommandSource): void | Promise<void>;
  restart(source?: CommandSource): void | Promise<void>;
  setShuffle(on: boolean, source?: CommandSource): void | Promise<void>;
  setConsume(on: boolean, source?: CommandSource): void | Promise<void>;
  setRepeat(mode: RepeatMode, source?: CommandSource): void | Promise<void>;
  setCrossfade(ms: number, source?: CommandSource): void | Promise<void>;
  /** Pure validation for adapters that must validate a complete body first. */
  validateCrossfade(ms: unknown): number;
  /** The registry publishes playback and metadata within the same change. */
  patchOptions(
    opts: PlaybackOptionsPatch,
    source: CommandSource | undefined,
    publish: (change: (types: string[]) => void) => Promise<void>,
  ): void | Promise<void>;
  setVolume(
    opts: { volume?: number; step?: number },
    source?: CommandSource,
  ): void | Promise<void>;
  seek(
    opts: { positionMs?: number; seekMs?: number },
    source?: CommandSource,
  ): boolean | Promise<boolean>;
  /** OwnTone queue add: `clear` first, then insert at `position` (omit =
   * append), `shuffle` mode set when given, and `play` starts playback (at
   * `playbackFromPosition` when given). One command, one emit. */
  queueAdd(
    songs: SongRow[],
    opts?: QueueAddOptions,
    source?: CommandSource,
  ): QueueEntry[] | Promise<QueueEntry[]>;
  /** Resolved core media. The composed source owner prepares URL facts before
   * publication; hats still resolve/admit their protocol's reference grammar. */
  queueAddSources(
    media: QueueMedia[],
    opts?: QueueAddOptions,
    source?: CommandSource,
  ): QueueEntry[] | Promise<QueueEntry[]>;
  /** Resolve the whole reference batch and prepare URL facts before mutation. */
  queueAddReferences(
    references: QueueAddReference[],
    opts?: QueueAddOptions,
    source?: CommandSource,
  ): Promise<QueueEntry[]>;
  queueClear(source?: CommandSource, expectedVersion?: number): void;
  /** Remove what comes after the current entry, which plays on. Without a
   * current entry everything is still to come: the same as queueClear. */
  queueClearUpcoming(
    source?: CommandSource,
    expectedVersion?: number,
  ): void | Promise<void>;
  queueRemove(
    entryId: number,
    preconditions?: QueuePreconditions,
    source?: CommandSource,
  ): void | Promise<void>;
  queueMove(
    entryId: number,
    destination: number | 'next',
    preconditions?: QueuePreconditions,
    source?: CommandSource,
  ): QueueMoveResult | Promise<QueueMoveResult>;
  queueCopyView(): QueueCopyCapture;
  /** Source-side receipt only: does not cancel or change playback/queue. */
  queueCopied(targetId: number, source?: CommandSource): void;
  /** Registry supplies the atomic publication, including the source receipt. */
  queueImport(
    snapshot: QueueCopyCapture,
    opts: QueueCopyOptions,
    source: CommandSource | undefined,
    publish: (change: () => void) => Promise<void>,
  ): Promise<void>;

  /** The engine's clock: end-of-item transition when progress reached the
   * item length (main.ts drives it on an interval; tests drive it directly).
   * Emits player (+queue when consume dropped the finished item). */
  advanceEnded(): void | Promise<void>;
  /** Core-owned stream source lifetime; transitions synchronously revoke it. */
  attachSink(sink?: PlaybackSink): () => void;
  openSource(entryId: number, generation: number): PlaybackSource | null;
  /** Resolve the next ordered read without changing public current. */
  prepareNextSource(after: PlaybackSource): NextSource | Promise<NextSource>;
  /** What preparing the source after this one depends on right now. */
  preparationState(after: PlaybackSource): PreparationState;
  admitSource(read: PlaybackRead): boolean;
  sourceAccepted(source: PlaybackSource, frames: bigint): boolean;
  /** Bind an admitted incoming head before its overlap mix enters native input.
   * Its source then counts as future input for edit reconciliation. */
  overlapSource(source: PlaybackSource, frames: bigint): boolean;
  /** Reserve possible native input before an async append; settle after its receipt. */
  beginSourceInput(source: PlaybackSource): (() => void) | null;
  reviseSourceCompletion(
    source: PlaybackSource,
    receipt: TimelineCompletion,
  ): readonly bigint[] | null;
  /** Reader has established final exhaustion, separately from decoder EOF. */
  finishSources(after: PlaybackSource): boolean;
  /** Reader may not prepare the existing successor. Playback stops before it
   * once this source has completed, unless a newer command takes over. */
  stopAfterSource(after: PlaybackSource, reason: SuccessorRefusal): boolean;
  /** Core read/preparation and scheduled-playing incarnations, never hat state. */
  sourcePlanView(): {
    reading: PlaybackSource | null;
    playing: PlaybackSource | null;
  };
  bindSource(
    source: PlaybackSource,
    streamId: bigint,
    epoch: bigint,
  ): TimelineSource | null;
  sealSource(source: PlaybackSource, target: bigint): boolean;
  sourceProgress(source: PlaybackSource, progress: TimelineProgress): boolean;
  sourceCompatibilityRemaining(source: PlaybackSource): number;
  /** Resolves after this source's matching core transition/cancellation commits,
   * not when the receipt is first observed. The boot can then acknowledge it. */
  completeSource(
    source: PlaybackSource,
    receipt: TimelineCompletion,
  ): Promise<boolean>;
  cancelSource(source: PlaybackSource): void;
  sourceAudio(source: PlaybackSource, durationMs: number): void;
  /** One bounded source retry, cancelled with the lease. Not a speaker retry. */
  retrySource(
    source: PlaybackSource,
    reason: SourceOutcome,
    signal?: AbortSignal,
  ): Promise<boolean>;
  reportSourceOutcome(source: PlaybackSource, outcome: SourceOutcome): boolean;
  /** Raw facts from the current source lease; no commands or hat labels. */
  reportSourceMetadata(
    source: PlaybackSource,
    metadata: SourceMetadata,
    sourceFrame?: bigint,
  ): boolean;

  /** Boot-time restore (main.ts): delegates to player.restore and records
   * it with source internal:restore. Refreshed activation facts can invalidate
   * the queue; other values came from the store. */
  restore(snapshot: RestoreSnapshot): void | Promise<void>;
  /** Look up saved entries after publication and return those found. Only a
   * complete observation gives up the rest; returns whether any still wait. */
  returnWithheld(complete?: boolean): Promise<boolean>;

  playerView(): PlayerStatus;
  /** Public observation after this generation's native position is adopted.
   * Never joins storage or remote cancellation readiness. */
  playerSnapshot(): Promise<PlayerStatus>;
  shuffleMethod(): Promise<ShuffleSettings['method']>;
  queueView(): { version: number; items: QueueEntry[] };
  /** One synchronous snapshot; offsets are relative to the selected view. */
  queuePageView(options: {
    view: 'upNext' | 'all';
    offset: number;
    limit: number;
  }): {
    version: number;
    currentEntryId: number | null;
    startIndex: number;
    total: number;
    items: QueueEntry[];
  };
  nowPlayingView(): Promise<NowPlayingViewRow[]>;
  /** This engine's live aggregate input. App sessions are household-owned. */
  serverNowPlayingView(): ServerNowPlayingRow | null;
  /** The last recorded engine mutation (null before the first). */
  lastCommand(): LastCommand | null;
  /** Flush the current bookmark at a core-owned atomic mutation boundary. */
  checkpoint(): void;
  /** Core lifecycle; also callable with a controlled report clock in tests. */
  expireReports(): Promise<boolean>;
  startReportExpiry(state: State): Promise<void>;
  /** Stop ticks/subscriptions and drain any in-flight expiry before store close. */
  close(): Promise<void>;
}

/** Natural predecessors finish before this reader, so their duplicate starts
 * at zero without consulting (or depending on) a personal bookmark. */
export function naturallyCompletesEpisode(
  episodeId: string,
  reason: SuccessorPlan['reason'],
  predecessors: readonly (QueueMedia | null)[],
): boolean {
  return reason === 'natural' &&
    predecessors.some((entry) =>
      entry?.reference.kind === 'episode' && entry.reference.id === episodeId
    );
}

export function createPlayback(deps: {
  playerId?: number;
  playerName?: () => string;
  capacity?: PlaybackCapacity;
  reserveQueueIds?: (count: number) => Promise<number>;
  player: Player;
  nowPlaying: NowPlaying;
  library: Pick<Library, 'getSong'>;
  cfg: { user?: string };
  outputs?: Pick<Outputs, 'list' | 'update'>;
  /** Server composition supplies the speaker owner. Engine-only callers can
   * stay synchronous without outbound adapters. */
  targets?: {
    preparePlayback(signal: AbortSignal): Promise<void>;
    hasPlaybackTarget(): boolean;
  };
  notify?: Notify;
  sessions?: Pick<Sessions, 'onSessionsEnded'>;
  /** Server composition owns this once. Standalone callers retain one-player
   * behavior by allowing createPlayback to own a private report service. */
  reports?: PlaybackReports;
  podcastProgress?: Pick<
    PodcastProgress,
    'capture' | 'resumePosition' | 'subscribe'
  >;
  /** Restart transparency (plan restart-transparency): when present, every
   * state change flushes the engine snapshot and queue, and a 1 Hz tick
   * keeps position_ms current while playing. */
  persistence?: PlayerPersistence;
  resolveQueueReference?: (
    reference: QueueReference,
  ) => Promise<QueueMedia | null>;
  /** Whether an episode has a copy to play. Adding one without it is refused. */
  hasEpisodeCopy?: (id: string) => Promise<boolean>;
  expandQueueReference?: (
    reference: QueueAddReference,
    username: string | undefined,
    limit: number,
  ) => Promise<QueueReference[]>;
  prepareQueueMedia?: (
    media: QueueMedia,
    signal: AbortSignal,
  ) => Promise<QueueMedia>;
  state?:
    & Pick<State, 'declare' | 'getTyped'>
    & Partial<Pick<State, 'onChange'>>;
  log?: Log;
}): Playback {
  const { player, library, outputs, notify, persistence } = deps;
  let ownerUserId: string | null = null;
  const progressMovement = createProgressMovement();
  type PlayerProgressFacts = ProgressCapture & {
    movement: ProgressMovementFacts;
  };
  function beginProgress() {
    const view = player.status();
    progressMovement.begin(
      view.current?.id ?? 0,
      view.current?.reference.kind === 'episode' ? ownerUserId : null,
      Math.max(0, Math.trunc(view.itemProgressMs)),
    );
  }
  let preparationContext: Readonly<{
    ownerUserId: string | null;
    token: symbol;
  }> = Object.freeze({ ownerUserId, token: Symbol() });
  function sourceContext() {
    if (preparationContext.ownerUserId !== ownerUserId) {
      preparationContext = Object.freeze({ ownerUserId, token: Symbol() });
    }
    return preparationContext;
  }
  const progressDependencies = new WeakMap<
    SuccessorPlan,
    Map<string, ProgressIdentity>
  >();
  function preparationDependsOnProgress(
    record: SourcePreparation,
    identity: ProgressIdentity,
  ) {
    const dependency = progressDependencies.get(record.plan)?.get(
      identity.episodeId,
    );
    return dependency?.userId === identity.userId &&
      (!record.media || record.media.reference.kind === 'episode' &&
          record.media.reference.id === identity.episodeId);
  }
  function progressFacts(naturalEnd = false): PlayerProgressFacts | undefined {
    const view = player.status();
    const entry = view.current;
    if (!ownerUserId || entry?.reference.kind !== 'episode') return;
    const positionMs = bookmark?.generation === view.generation
      ? bookmark.position
      : Math.max(0, Math.trunc(view.itemProgressMs));
    const movement = progressMovement.snapshot(positionMs, naturalEnd);
    if (!movement) return;
    return {
      userId: ownerUserId,
      episodeId: entry.reference.id,
      durationMs: queueDuration(entry),
      positionMs,
      naturalEnd,
      movement,
    };
  }
  function captureProgress(facts: PlayerProgressFacts | undefined) {
    if (!facts || !deps.podcastProgress) return;
    const moved = facts.movement.capture();
    if (moved !== false) {
      const { movement: _movement, ...capture } = facts;
      deps.podcastProgress.capture({ ...capture, moved });
    }
  }
  function selectionOwner(source?: CommandSource): string | null {
    return source?.kind === 'http' ? source.userId ?? null : null;
  }
  const operations = createOperationScope('Player');
  const timeline = createPlaybackTimeline();
  const timelineSources = new WeakMap<PlaybackSource, TimelineSource>();
  const reads = new WeakMap<PlaybackRead, SourcePreparation>();
  const futureOutcomes = new WeakMap<PlaybackSource, SourceOutcome>();
  let continuous = false;
  let inputEnded: PlaybackSource | null = null;
  // Set by an edit behind an accepted transition: native input after this
  // source is stale and is replaced once this source plays.
  let intactThrough: PlaybackSource | null = null;
  let refused: {
    after: PlaybackSource;
    reason: SuccessorRefusal;
    command: CommandHandle | undefined;
  } | undefined;
  let reanchoring: {
    generation: number;
    position: Promise<number>;
    ready: Promise<void>;
  } | undefined;
  const sinks = new Set<PlaybackSink>();
  let cutting: TimelineSource | undefined;
  let bookmark: { generation: number; position: Promise<number> } | undefined;
  let closeWork: Promise<void> | undefined;
  let activeReservation: PlaybackReservation | undefined;
  const needsCapacity = () =>
    deps.capacity &&
    outputs?.list().some((out) =>
      out.selected && out.type === deps.capacity!.protocol
    );
  const releaseInactiveCapacity = () => {
    if (player.status().state !== 'play' || !needsCapacity()) {
      activeReservation?.release();
      activeReservation = undefined;
    }
  };
  const reserveStart = (starts: boolean, controller?: AbortController) => {
    const reservation = starts && needsCapacity()
      ? deps.capacity!.reserve()
      : undefined;
    controller?.signal.addEventListener('abort', () => reservation?.release(), {
      once: true,
    });
    return reservation;
  };
  const commitStart = <T>(
    reservation: PlaybackReservation | undefined,
    commit: () => T,
  ): T => {
    if (reservation && !reservation.isCurrent()) {
      throw new PlaybackError(
        'playback_cancelled',
        'Playback reservation expired',
      );
    }
    const result = commit();
    if (
      reservation?.isCurrent() && player.status().state === 'play' &&
      needsCapacity()
    ) {
      const previous = activeReservation;
      activeReservation = deps.capacity!.reserve();
      previous?.release();
    }
    releaseInactiveCapacity();
    return result;
  };
  const log = deps.log ?? scopedLog('playback');
  const defaultQueueLimit = 8192;
  deps.state?.declare('playback.queueLimit', {
    type: 'integer',
    minimum: 1,
    maximum: 9007199254740990,
    default: defaultQueueLimit,
    description:
      'Maximum queue entries per server player; additions are atomic',
  });
  deps.state?.declare('playback.shuffleMethod', {
    type: 'string',
    enum: ['melofon', 'preshuffle', 'random'],
    default: 'melofon',
    description: 'How shuffle orders songs, for every player',
  });
  deps.state?.declare('playback.reshuffleOnAdd', {
    type: 'boolean',
    default: false,
    description:
      'Adding songs while shuffled reshuffles everything still to come',
  });
  const queueLimit = async () =>
    Number(
      await deps.state?.getTyped('playback.queueLimit') ?? defaultQueueLimit,
    );
  const checkSize = (count: number, opts: QueueAddOptions, limit: number) => {
    if (count + (opts.clear ? 0 : player.queue().items.length) > limit) {
      throw new QueueLimitError(limit);
    }
  };
  const recoverySettings = {
    retryBackoffMs: {
      type: 'array',
      items: { type: 'integer', minimum: 0, maximum: 600000 },
      default: [1000, 2000, 5000],
      description: 'One delay per web source retry; empty disables retries',
    },
    retryResetAudioMs: {
      type: 'integer',
      minimum: 1,
      maximum: 3600000,
      default: 30000,
      description:
        'Delivered audio in one attempt before replenishing source retries',
    },
  };
  for (const [key, schema] of Object.entries(recoverySettings)) {
    deps.state?.declare(`playback.source.${key}`, schema);
  }
  let recovery = { generation: -1, attempts: 0, audioMs: 0 };
  const sourceRecovery = new WeakMap<PlaybackSource, typeof recovery>();
  const failedSources = new Set<number>();
  const recoveryForRun = () => {
    const generation = player.status().generation;
    if (recovery.generation !== generation) {
      recovery = sourcePlans.playing && player.hasSource(sourcePlans.playing) &&
          sourceRecovery.get(sourcePlans.playing) ||
        { generation, attempts: 0, audioMs: 0 };
      recovery.generation = generation;
    }
    return recovery;
  };
  const recoveryForSource = (source: PlaybackSource) => {
    let run = sourceRecovery.get(source);
    if (!run) {
      run = source === sourcePlans.playing
        ? recoveryForRun()
        : { generation: source.generation, attempts: 0, audioMs: 0 };
      sourceRecovery.set(source, run);
    }
    return run;
  };
  const ownsSource = (source: PlaybackSource) =>
    !operations.closed && player.hasSource(source) &&
    (sourcePlans.playing === source ||
      sourcePlans.admitted.some((record) => record.source === source));
  let failedSource: PlaybackSource | null = null;
  let failureWork:
    | { source: PlaybackSource; promise: Promise<void> }
    | undefined;
  const selectedSpeakers = () =>
    (outputs?.list() ?? []).filter((o) => o.selected).map(
      ({ id, name }) => ({ id, name }),
    );
  const hasServerRow = () => player.status().current !== null;
  const invalidateNowPlaying = () =>
    notify?.emit(['nowPlaying'], undefined, 'all');

  // Provenance (plan command-provenance): every mutation is recorded and
  // logged with its source. Unsourced callers are internal drivers.
  let last: LastCommand | null = null;
  let commander: ServerNowPlayingRow['commander'] = null;
  function attributeCommand(source: CommandSource) {
    if (source.kind !== 'http') return;
    const { userId, user } = source;
    if (userId === undefined || user === undefined) {
      commander = null;
    } else if (commander?.id !== userId || commander.username !== user) {
      commander = { id: userId, username: user };
    }
  }
  const serverNowPlayingView = (): ServerNowPlayingRow | null => {
    const status = player.status();
    if (status.current === null || status.clock === null) return null;
    const { id, ...media } = status.current;
    return {
      ...media,
      kind: 'server',
      entryId: id,
      playerId: deps.playerId ?? 1,
      playerName: deps.playerName?.() ?? 'melofon',
      label: 'melofon',
      commander: commander && { ...commander },
      speakers: selectedSpeakers(),
      positionMs: status.itemProgressMs,
      positionAtMs: status.positionAtMs,
      startedAtMs: status.clock.startedAtMs,
      reportedAtMs: status.clock.reportedAtMs,
      state: status.state === 'play' ? 'playing' : 'paused',
      ...(status.stoppedAtBookmark && { stoppedAtBookmark: true as const }),
      playbackRate: status.playbackRate,
    };
  };
  let serverPresent = hasServerRow();
  let announcedCommander: ServerNowPlayingRow['commander'] = commander;
  let announcedQueueVersion = player.queue().version;
  let savingQueueVersion = announcedQueueVersion;
  // Engine events keep their existing vocabulary. The aggregate additionally
  // changes on clock/current transitions and on external attribution changes,
  // including commands (volume/options/queue edits) without a player event.
  const emit = (types: string[]) => {
    reconcileFuture();
    const version = player.queue().version;
    if (version !== announcedQueueVersion) {
      announcedQueueVersion = version;
      if (!types.includes('queue')) {
        if (version !== savingQueueVersion) flushQueue();
        types = [...types, 'queue'];
      }
    }
    const present = hasServerRow();
    const changed = (types.includes('player') && (present || serverPresent)) ||
      (present && commander !== announcedCommander);
    serverPresent = present;
    announcedCommander = commander;
    const engineTypes = types.filter((type) =>
      ['player', 'players', 'queue', 'volume', 'options'].includes(type)
    );
    const keys = deps.playerId === undefined ? undefined : Object.fromEntries(
      engineTypes.map((type) => [type, [String(deps.playerId)]]),
    );
    if (changed && !types.includes('nowPlaying')) {
      types = [...types, 'nowPlaying'];
    }
    notify?.emit(types, keys, 'all');
    releaseInactiveCapacity();
  };
  // Playback owns the aggregate dependency on selected target names/ids, not
  // hats or individual output call sites. Ignore volume, admission and other
  // output facts which do not appear in this view. Drop the subscription on close.
  let speakers = JSON.stringify(selectedSpeakers());
  const commands = createCommandLane();
  const successorPlan = (
    reason: SuccessorPlan['reason'],
    after?: PlaybackSource,
  ): SuccessorPlan | null => {
    let projected: { plan: SuccessorPlan; entryId: number } | undefined;
    if (after && after !== sourcePlans.playing) {
      let found = false;
      for (const record of sourcePlans.admitted) {
        const current = player.successorPlan('natural', undefined, projected);
        const plan = reconcilePlaybackSuccessor(
          record.plan,
          current,
          record.through,
        );
        if (!plan || !record.source || record.source.signal.aborted) {
          return null;
        }
        projected = { plan, entryId: record.source.entryId };
        if (record.source === after) {
          found = true;
          break;
        }
      }
      if (!found) return null;
    }
    return player.successorPlan(reason, failedSources, projected);
  };
  const needsPreparation = (item: QueueMedia) =>
    deps.prepareQueueMedia && item.facts.kind === 'web' &&
    item.facts.mode === 'unknown';
  const sourcePlans = createSourcePlanOwner({
    player,
    context: sourceContext,
    startPosition(item, plan, after) {
      if (!deps.podcastProgress || item.reference.kind !== 'episode') return 0;
      const episodeId = item.reference.id;
      // Every predecessor in this read-ahead chain will naturally complete
      // before this reader plays, even if its personal write is still pending.
      const predecessors: (QueueMedia | null)[] = [player.status().current];
      for (const record of sourcePlans.admitted) {
        if (!after || after === sourcePlans.playing) break;
        predecessors.push(record.media);
        if (record.source === after) break;
      }
      if (naturallyCompletesEpisode(episodeId, plan.reason, predecessors)) {
        return 0;
      }
      // Keep the facts actually consulted, not ancestry reconstructed after a
      // promotion. Register before the first await so pending reads are fenced.
      if (ownerUserId) {
        let dependencies = progressDependencies.get(plan);
        if (!dependencies) {
          dependencies = new Map();
          progressDependencies.set(plan, dependencies);
        }
        dependencies.set(
          episodeId,
          Object.freeze({
            userId: ownerUserId,
            episodeId,
          }),
        );
      }
      return deps.podcastProgress.resumePosition(
        ownerUserId,
        item.reference.id,
      );
    },
    current: successorPlan,
    afterCurrent: successorPlan,
    resolve(item, signal) {
      const resolved = (media: QueueMedia | null) => {
        signal.throwIfAborted();
        return media && needsPreparation(media)
          ? deps.prepareQueueMedia!(media, signal)
          : media;
      };
      const media =
        resolvesAtActivation(item.reference) && deps.resolveQueueReference
          ? activationMedia(item, deps.resolveQueueReference)
          : item;
      return media instanceof Promise ? media.then(resolved) : resolved(media);
    },
  });
  let pendingStart: CommandHandle | undefined;
  let pendingEntryStart: CommandHandle | undefined;
  let startEnded: PromiseWithResolvers<void> | undefined;
  const endStart = (command: CommandHandle | undefined) => {
    if (pendingStart !== command) return;
    pendingStart = undefined;
    startEnded?.resolve();
    startEnded = undefined;
  };
  const submitCommand = () => {
    endStart(pendingStart);
    return commands.submit();
  };
  // A completed start stays the authority for its natural successors. Callers
  // name what they revoke: `pendingStart`, or the lane's current command.
  const cancelStart = (command: CommandHandle | undefined) => {
    command?.cancel();
    endStart(command);
  };
  // An edit cancels a waiting start which was planned from queue positions. One
  // which names its entry finds it again, or reports it missing.
  const cancelPositionalStart = () => {
    if (
      pendingStart && pendingStart !== pendingEntryStart &&
      sourcePlans.reading?.command !== pendingStart
    ) cancelStart(pendingStart);
  };
  const targetKey = () =>
    JSON.stringify(
      outputs?.list().filter((o) => o.selected).map((
        o,
      ) => [o.id, o.type, o.host, o.port]),
    );
  let targets = targetKey();
  const transition = <T>(
    starts: boolean,
    commit: (
      activate: Activate,
      prepareNew: PrepareNew,
      fallbackId?: number | null,
    ) => T,
    authority?: PlaybackAuthority,
    activation?: ActivationPlan,
    submitted?: CommandHandle,
    selection?: {
      source?: CommandSource;
      adopt?: boolean;
      positionMs?: number;
      restore?: boolean;
      movement?: boolean;
      explicitChoice?: boolean;
    },
  ): T | Promise<T> =>
    operations.runImmediate((operation) => {
      const externalCurrent = () =>
        !operations.closed &&
        (!authority || !authority.signal.aborted && authority.isCurrent());
      const cancelled = () =>
        new PlaybackError('playback_cancelled', 'Playback start cancelled');
      if (!externalCurrent()) throw cancelled();
      const command = submitted ?? submitCommand();
      const current = () => externalCurrent() && command.isCurrent();
      if (!current()) throw cancelled();
      const before = player.queue().items;
      let candidate = activation?.entry;
      const destinationOwner = selection && !selection.restore
        ? selectionOwner(selection.source)
        : ownerUserId;
      const personalSelection = selection?.explicitChoice ||
        activation?.traversal === 'next';
      function isNewOccurrence(
        item: PlannedOccurrence | undefined,
        currentEntryId = player.status().current?.id,
      ) {
        return item && (item.kind === 'new' ||
          item.entryId !== currentEntryId ||
          personalSelection && destinationOwner !== null &&
            destinationOwner !== ownerUserId &&
            item.media.reference.kind === 'episode');
      }
      const canResume = activation && !selection?.restore &&
        selection?.positionMs === undefined && !!deps.podcastProgress;
      const needsResume = () =>
        canResume &&
        activationCandidates(player, activation).some((item) =>
          isNewOccurrence(item) && item.media.reference.kind === 'episode'
        );
      const resumeAtAdmission = needsResume();
      let initialPosition: number | undefined;
      const originalCommit = commit;
      commit = (activate, prepareNew, fallbackId) => {
        const previous = player.status();
        const outgoing = progressFacts(
          activation?.successor?.reason === 'natural',
        );
        return originalCommit(
          (added) => {
            const result = activate(added);
            const current = player.status();
            const selected = current.current && {
              kind: 'existing' as const,
              entryId: current.current.id,
              media: current.current,
            };
            const changed = previous.current?.id !== current.current?.id ||
              current.generation !== previous.generation &&
                (activation?.successor ||
                  isNewOccurrence(selected ?? undefined, previous.current?.id));
            if (changed) {
              captureProgress(outgoing);
              ownerUserId = current.current ? destinationOwner : null;
              if (
                !activation?.successor && initialPosition !== undefined &&
                current.current
              ) {
                player.initialPosition(initialPosition);
              }
              beginProgress();
            } else if (selection?.adopt && current.current && !ownerUserId) {
              ownerUserId = destinationOwner;
              beginProgress();
            }
            if (
              current.current &&
              (selection?.movement ||
                !changed && (activation?.traversal === 'previous' ||
                    activation?.traversal === 'entry') &&
                  current.current.id === previous.current?.id &&
                  current.generation !== previous.generation)
            ) {
              progressMovement.explicit();
            }
            return result;
          },
          prepareNew,
          fallbackId,
        );
      };
      const needsResolution = starts && activation && candidate &&
        (deps.resolveQueueReference &&
            resolvesAtActivation(candidate.media.reference) ||
          needsPreparation(candidate.media));
      const pendingBookmark =
        bookmark?.generation === player.status().generation
          ? bookmark.position
          : undefined;
      if (activation?.successor) {
        const generation = player.status().generation;
        const controller = new AbortController();
        const reservation = reserveStart(starts, controller);
        const abort = () => controller.abort();
        operation.signal.addEventListener('abort', abort, { once: true });
        authority?.signal.addEventListener('abort', abort, { once: true });
        command.signal.addEventListener('abort', abort, { once: true });
        pendingStart = command;
        const authoritative = () =>
          current() && !controller.signal.aborted &&
          player.status().generation === generation;
        const finish = () => {
          reservation?.release();
          operation.signal.removeEventListener('abort', abort);
          authority?.signal.removeEventListener('abort', abort);
          command.signal.removeEventListener('abort', abort);
          endStart(command);
        };
        const prepare = (plan: SuccessorPlan): T | Promise<T> => {
          if (!authoritative()) throw cancelled();
          const record = sourcePlans.prepare(plan, command);
          const retry = (): T | Promise<T> => {
            if (!authoritative()) throw cancelled();
            return prepare(successorPlan(plan.reason)!);
          };
          const publish = (
            selected: Awaited<SourcePreparation['ready']>,
          ): T | Promise<T> => {
            if (!authoritative()) throw cancelled();
            if (!sourcePlans.validate(record)) return retry();
            const entryId = selected?.source.entryId ?? null;
            return commitStart(reservation, () =>
              commit(() => {
                let result: AdvanceResult = 'none';
                sourcePlans.commit(record, (current) => {
                  const prepared =
                    sourcePlans.playing && !sourcePlans.playing.signal.aborted
                      ? record.source ?? undefined
                      : undefined;
                  result = player.applySuccessor(
                    current,
                    entryId,
                    prepared,
                  );
                  if (result !== 'none' && selected && !prepared) {
                    player.initialPosition(selected.source.startMs);
                  }
                  if (result !== 'none' && selected?.refreshed) {
                    player.replaceOccurrence(entryId!, selected.media);
                  }
                  return result !== 'none';
                });
                return result;
              }, (media) => media));
          };
          const prepared = (selected: Awaited<SourcePreparation['ready']>) => {
            // Even exhaustion retains the existing natural target preflight.
            // An append can create a destination while this boundary is held.
            const targets = starts
              ? deps.targets?.preparePlayback(controller.signal)
              : undefined;
            return targets instanceof Promise
              ? targets.then(() => publish(selected))
              : publish(selected);
          };
          const failed = (error: unknown): T | Promise<T> => {
            if (!authoritative()) throw cancelled();
            if (!sourcePlans.validate(record)) return retry();
            throw error;
          };
          const ready = record.ready;
          return ready instanceof Promise
            ? ready.then(prepared, failed)
            : prepared(ready);
        };
        try {
          const result = pendingBookmark
            ? pendingBookmark.then(() => prepare(activation.successor!))
            : prepare(activation.successor);
          if (result instanceof Promise) return result.finally(finish);
          finish();
          return result;
        } catch (error) {
          finish();
          throw error;
        }
      }
      if (
        (!starts || !deps.targets) && !needsResolution && !resumeAtAdmission &&
        !pendingBookmark
      ) {
        const reservation = reserveStart(starts);
        try {
          return commitStart(
            reservation,
            () =>
              commit(
                () => undefined,
                (media) => media,
              ),
          );
        } finally {
          reservation?.release();
        }
      }
      const controller = new AbortController();
      const reservation = reserveStart(starts, controller);
      const abort = () => controller.abort();
      operation.signal.addEventListener('abort', abort, { once: true });
      authority?.signal.addEventListener('abort', abort, { once: true });
      command.signal.addEventListener('abort', abort, { once: true });
      pendingStart = command;
      if (activation?.traversal === 'entry') pendingEntryStart = command;
      const namedCandidates = activation?.traversal === 'entry'
        ? activationCandidates(player, activation)
        : undefined;
      const navigation = activation?.traversal === 'next' ||
        activation?.traversal === 'previous';
      const admittedCandidates = navigation
        ? activationCandidates(player, activation!)
        : undefined;
      let originalPreparation:
        | { occurrence: PlannedOccurrence | undefined }
        | undefined;
      function requireOriginalPosition(
        occurrence: PlannedOccurrence | undefined,
      ) {
        const entryId = occurrence?.kind === 'existing'
          ? occurrence.entryId
          : undefined;
        const originalIndex = before.findIndex((entry) => entry.id === entryId);
        const traversal = activation?.traversal;
        if (
          traversal !== 'entry' && originalIndex >= 0 &&
          player.queue().items[originalIndex]?.id !== entryId
        ) {
          throw cancelled();
        }
      }
      let preparedSelection:
        | {
          entryId: number | undefined;
          ownerUserId: string | null;
          candidates: PlannedOccurrence[];
          exhausted: boolean;
        }
        | undefined;
      function currentActivation() {
        const traversal = activation?.traversal;
        if (traversal === 'next' || traversal === 'previous') {
          return existingActivation(
            player.queue().items,
            player.traversalIndex(traversal),
            { traversal, direction: activation?.direction },
          );
        }
        if (traversal === 'entry' && activation?.entry?.kind === 'existing') {
          requireEntry(activation.entry.entryId);
          const byId = new Map(
            player.queue().items.map(({ id, ...media }) => [
              id,
              { kind: 'existing' as const, entryId: id, media },
            ]),
          );
          // A named choice retains its admitted fallback order across moves
          // and repeated passes. Only its source facts are refreshed by id.
          const items = namedCandidates!.flatMap<PlannedOccurrence>((item) => {
            if (item.kind === 'new') return [item];
            const live = byId.get(item.entryId);
            return live ? [live] : [];
          });
          return { ...activation, entry: items[0], items };
        }
        // Additions, removals and restores own their prospective queue.
        return activation;
      }
      function preparationCandidates(plan: ActivationPlan | undefined) {
        if (!plan) return [];
        return plan.traversal === 'entry'
          ? plan.items
          : activationCandidates(player, plan);
      }
      function samePreparationInput(
        prepared: PlannedOccurrence,
        live: PlannedOccurrence | undefined,
      ) {
        return live && prepared.kind === live.kind &&
          (prepared.kind === 'existing'
            ? live.kind === 'existing' && prepared.entryId === live.entryId
            : live.kind === 'new' && prepared.offset === live.offset) &&
          prepared.media.reference === live.media.reference &&
          prepared.media.facts === live.media.facts;
      }
      function selectionIsPrepared() {
        if (!preparedSelection) return false;
        if (activation?.traversal === 'entry' && !preparedSelection.exhausted) {
          const destination = preparedSelection.candidates.at(-1);
          // A named choice may fall forward to playable media, but losing that
          // prepared occurrence is still a missing-entry outcome, not a new choice.
          if (destination?.kind === 'existing') {
            requireEntry(
              destination.entryId,
            );
          }
        }
        if (
          (personalSelection || canResume) &&
          (preparedSelection.entryId !== player.status().current?.id ||
            preparedSelection.ownerUserId !== ownerUserId)
        ) return false;
        const live = currentActivation();
        const candidates = preparationCandidates(live);
        return preparedSelection.candidates.every((item, index) =>
          samePreparationInput(item, candidates[index])
        ) &&
          (!preparedSelection.exhausted ||
            candidates.length === preparedSelection.candidates.length);
      }
      const prepare = async () => {
        await pendingBookmark;
        // Source and resume preparation belong to the same live destination.
        // Native promotions may change it without superseding this command.
        while (true) {
          if (!current() || controller.signal.aborted) throw cancelled();
          if (originalPreparation) {
            requireOriginalPosition(originalPreparation.occurrence);
          }
          // The first pass retains admission-time source/fallback inputs even
          // when a bookmark held it. Later passes may follow live navigation.
          const firstNavigationPass = navigation && !originalPreparation;
          const effective = firstNavigationPass
            ? activation
            : currentActivation();
          candidate = effective?.entry;
          const ordered = firstNavigationPass
            ? admittedCandidates!
            : preparationCandidates(effective);
          preparedSelection = {
            entryId: player.status().current?.id,
            ownerUserId,
            candidates: [],
            exhausted: !candidate,
          };
          let selected:
            | { occurrence: PlannedOccurrence; media: QueueMedia }
            | null
            | undefined;
          const resolve = starts && candidate &&
            (deps.resolveQueueReference &&
                resolvesAtActivation(candidate.media.reference) ||
              needsPreparation(candidate.media));
          if (resolve) {
            selected = null;
            for (const item of ordered) {
              preparedSelection.candidates.push(item);
              let media: QueueMedia | null =
                resolvesAtActivation(item.media.reference) &&
                  deps.resolveQueueReference
                  ? await activationMedia(
                    item.media,
                    deps.resolveQueueReference,
                  )
                  : item.media;
              if (!current() || controller.signal.aborted) throw cancelled();
              if (media && needsPreparation(media)) {
                media = await deps.prepareQueueMedia!(media, controller.signal);
              }
              if (!current() || controller.signal.aborted) throw cancelled();
              if (media) {
                selected = { occurrence: item, media };
                break;
              }
            }
            preparedSelection.exhausted = selected === null;
          } else if (candidate) {
            preparedSelection.candidates.push(candidate);
          }
          if (navigation) {
            originalPreparation ??= {
              occurrence: selected?.occurrence ?? candidate,
            };
            requireOriginalPosition(originalPreparation.occurrence);
          }
          const destination = selected?.media ?? candidate?.media;
          initialPosition = undefined;
          if (
            canResume &&
            selected !== null &&
            isNewOccurrence(selected?.occurrence ?? candidate) &&
            destination?.reference.kind === 'episode'
          ) {
            const outgoing = progressFacts();
            initialPosition = outgoing?.userId === destinationOwner &&
                outgoing.episodeId === destination.reference.id &&
                await outgoing.movement.moved
              ? await capturedResumePosition(outgoing)
              : await deps.podcastProgress!.resumePosition(
                destinationOwner,
                destination.reference.id,
              );
          }
          if (!current() || controller.signal.aborted) throw cancelled();
          if (starts && selected !== null) {
            await deps.targets?.preparePlayback(controller.signal);
          }
          if (!current() || controller.signal.aborted) throw cancelled();
          if (originalPreparation) {
            requireOriginalPosition(originalPreparation.occurrence);
          }
          if (selectionIsPrepared()) return selected;
        }
      };
      const publish = (
        selected: Awaited<ReturnType<typeof prepare>>,
      ): T | Promise<T> => {
        if (
          controller.signal.aborted || !current()
        ) throw cancelled();
        // A preparation plan refers to occurrences, not reusable ordinals. Queue
        // additions may publish during this await without cancelling the start.
        // Validate the original anchor before the command mutates anything; future
        // queues (consume/add/restore) are installed synchronously by commit.
        const planned = selected?.occurrence ?? candidate;
        const entryId = planned?.kind === 'existing'
          ? planned.entryId
          : undefined;
        requireOriginalPosition(
          navigation ? originalPreparation!.occurrence : planned,
        );
        if (!selectionIsPrepared()) return prepare().then(publish);
        const traversal = activation?.traversal;
        const fallbackId = traversal && selected !== undefined
          ? selected === null
            ? null
            : selected.occurrence !== candidate
            ? entryId
            : undefined
          : undefined;
        const result = commitStart(reservation, () =>
          commit((added) => {
            if (selected === undefined) return;
            if (selected === null) {
              player.stop();
              return;
            }
            const occurrence = selected.occurrence;
            // Existing identities were validated before commit. New media was
            // prepared before insertion and receives its id only at publication.
            if (occurrence.kind === 'existing') {
              player.replaceOccurrence(occurrence.entryId, selected.media);
            }
            if (occurrence !== candidate && fallbackId === undefined) {
              const id = occurrence.kind === 'existing'
                ? occurrence.entryId
                : added![occurrence.offset].id;
              player.playOccurrence(id);
            }
          }, (media) => {
            const occurrence = selected?.occurrence;
            return occurrence?.kind === 'new'
              ? media.map((item, offset) =>
                offset === occurrence.offset ? selected!.media : item
              )
              : media;
          }, fallbackId));
        if (selected !== undefined) {
          flushQueue();
          emit(['queue']);
        }
        return result;
      };
      return prepare().then(publish).catch((error) => {
        // Cancellation is an authority outcome, including aborts rejected by an
        // asynchronous source owner, never a failed restore to publish afterward.
        if (controller.signal.aborted || !current()) throw cancelled();
        throw error;
      }).finally(() => {
        reservation?.release();
        authority?.signal.removeEventListener('abort', abort);
        command.signal.removeEventListener('abort', abort);
        operation.signal.removeEventListener('abort', abort);
        endStart(command);
      });
    });
  const unsubscribeOutputs = outputs &&
    notify?.subscribe((types, _keys, audience) => {
      if (audience !== 'all' || !types.includes('outputs')) return;
      const next = JSON.stringify(selectedSpeakers());
      const changed = speakers !== next;
      speakers = next;
      const key = targetKey();
      if (key !== targets) {
        targets = key;
        cancelStart(pendingStart);
      }
      if (pendingStart && deps.targets && !deps.targets.hasPlaybackTarget()) {
        cancelStart(pendingStart);
      }
      if (
        deps.targets && player.status().state === 'play' &&
        !deps.targets.hasPlaybackTarget()
      ) {
        cancelStart(commands.capture());
        pauseAtCutoff();
        record('pause', undefined, {
          kind: 'internal',
          via: 'playback-target-loss',
        }, 'pause');
        flushState();
        emit(['player']);
      }
      if (changed && hasServerRow()) invalidateNowPlaying();
      releaseInactiveCapacity();
      // A playing engine can acquire its first constrained output through a
      // membership command. Registry admission holds a ticket during this
      // synchronous notification, but only playback retains active demand.
      if (
        player.status().state === 'play' && needsCapacity() &&
        !activeReservation
      ) {
        activeReservation = deps.capacity!.reserve();
      }
    });
  const record = (
    kind: string,
    detail: string | undefined,
    source?: CommandSource,
    intent: LastCommand['intent'] = 'none',
    queueCleared = false,
    facts?: Record<string, unknown>,
  ): void => {
    const src = source ?? { kind: 'internal' as const };
    if (intent !== 'none' && src.via !== 'source-outcome') {
      failedSources.clear();
    }
    attributeCommand(src);
    last = {
      kind,
      ...(detail !== undefined ? { detail } : {}),
      source: src,
      atMs: Date.now(),
      intent,
      queueCleared,
    };
    if (kind !== 'restore') persistence?.saveCommand?.(last.atMs);
    log.event('command', {
      command: kind,
      facts,
      source: src,
      intent,
      queueCleared,
    });
  };

  // Persistence flushes: the same paths that emit. Fire-and-forget — the
  // adapter serializes writes; the engine stays synchronous.
  const stateSnapshot = () => {
    const status = player.status();
    return {
      ...player.placeSnapshot(),
      ownerUserId,
      repeat: status.repeat,
      shuffle: status.shuffle,
      consume: status.consume,
      ...player.shuffleSnapshot(),
    };
  };
  const bookmarkPosition = () =>
    bookmark?.generation === player.status().generation
      ? bookmark.position
      : undefined;
  function pauseCompletion(): void | Promise<void> {
    return bookmarkPosition()?.then(() => {});
  }
  async function playerSnapshot(): Promise<PlayerStatus> {
    // A newer command may have replaced the generation while this receipt was
    // pending. Read that generation, never return the old command's snapshot.
    let position = bookmarkPosition();
    while (position) {
      await position;
      const next = bookmarkPosition();
      if (next === position) break;
      position = next;
    }
    return player.status();
  }
  function flushQueue() {
    reconcileFuture();
    const queue = player.queueSnapshot();
    savingQueueVersion = queue.version;
    persistence?.saveQueue(queue, stateSnapshot(), bookmarkPosition());
  }
  function flushState() {
    if (player.queue().version !== savingQueueVersion) return flushQueue();
    reconcileFuture();
    persistence?.saveState(stateSnapshot(), bookmarkPosition());
  }
  // All explicit and induced pauses share the same capture. The engine publishes
  // intent immediately; saves capture this command's immutable position receipt
  // in their existing ordered batch, including membership publications.
  const pauseAtCutoff = (intent: 'pause' | 'stop' = 'pause') => {
    const view = player.status();
    const source = sourcePlans.playing;
    const mapping = source ? timelineSources.get(source) : undefined;
    let cutoff: Promise<void> | null = null;
    let generation = view.generation;
    let positionMs = view.itemProgressMs;
    if (view.state === 'play' && mapping) {
      for (const sink of sinks) {
        cutoff = sink.cutoff(mapping, intent, (result) => {
          if (!timeline.cancel(mapping, result)) {
            throw new Error('Native source cutoff did not match its bookmark');
          }
          positionMs = timeline.position(mapping)!.positionMs;
          const adopted = player.freezePosition(generation, positionMs);
          timeline.retire(mapping);
          if (adopted) emit(['player']);
        });
        if (cutoff) break;
      }
    }
    cutting = cutoff ? mapping : undefined;
    player.pause(intent);
    cutting = undefined;
    if (!cutoff || !mapping) {
      captureProgress(progressFacts());
      return;
    }
    generation = player.status().generation;
    const position = operations.run(async () => {
      try {
        await cutoff;
      } catch (error) {
        log.event('media_failed', {
          operation: 'source-cutoff',
          path: String(mapping.entryId),
          error,
        });
      } finally {
        timeline.retire(mapping);
      }
      return positionMs;
    });
    bookmark = { generation, position };
    captureProgress(progressFacts());
    void position.catch((error) =>
      log.event('media_failed', {
        operation: 'source-cutoff',
        path: String(mapping.entryId),
        error,
      })
    );
  };
  // The transition into a still-valid successor is already mixed. Let it play
  // and replace the stale input behind it when that successor is current.
  const keepAcceptedThrough = (index: number) => {
    const kept = sourcePlans.admitted.slice(0, index + 1);
    if (!kept.some(({ source }) => source === intactThrough)) {
      intactThrough = kept[index].source;
    }
  };
  const reconcileFuture = () => {
    const lostReader = sourcePlans.playing?.signal.aborted === true;
    if (
      lostReader &&
      (!continuous ||
        player.status().generation !== sourcePlans.playingGeneration)
    ) {
      sourcePlans.discardFuture();
      continuous = false;
      inputEnded = null;
      intactThrough = null;
      return;
    }
    const invalid = lostReader ? 0 : sourcePlans.reconcile();
    if (invalid < 0) return;
    const discarded = sourcePlans.admitted.slice(invalid);
    const accepted = discarded.some((record) => {
      const mapping = record.source && timelineSources.get(record.source);
      return mapping && timeline.hasInput(mapping);
    });
    if (!accepted || invalid > 0) {
      if (accepted) keepAcceptedThrough(invalid - 1);
      sourcePlans.discardFuture(invalid);
      inputEnded = null;
      return;
    }
    reanchorPlaying();
  };
  // Replace everything native after the playing source's position: fence it,
  // then reopen the same occurrence there with the current successor.
  const reanchorPlaying = () => {
    const primary = sourcePlans.playing;
    const mapping = primary && timelineSources.get(primary);
    const view = player.status();
    if (!primary || !mapping || view.state !== 'play') return;
    if (reanchoring) return;
    const position = Promise.withResolvers<number>();
    const ready = Promise.withResolvers<void>();
    const work = {
      generation: view.generation,
      position: position.promise,
      ready: ready.promise,
    };
    reanchoring = work;
    bookmark = { generation: view.generation, position: work.position };
    let captured = false;
    let replacementGeneration: number | undefined;
    let pending: Promise<void> | null = null;
    const capture = (cutoff: TimelineCutoff) => {
      if (captured) throw new Error('Duplicate future-input cutoff');
      captured = true;
      // A newer explicit command may already have retired this old mapping.
      // Its native fence is still joined, but cannot replace the newer intent:
      // the player refuses a reanchor of any other generation.
      const mapped = timeline.position(mapping) !== null;
      if (mapped && !timeline.cancel(mapping, cutoff)) {
        throw new Error('Invalid future-input cutoff');
      }
      if (!mapped && player.status().generation === view.generation) {
        log.event('media_failed', {
          operation: 'future-input-cutoff',
          path: String(primary.entryId),
          error: new Error(
            'Cutoff has no source record; restarting at the last position',
          ),
        });
      }
      const value = timeline.position(mapping)?.positionMs ??
        view.itemProgressMs;
      if (player.reanchorSource(view.generation, primary.entryId, value)) {
        replacementGeneration = player.status().generation;
        if (bookmark?.position === work.position) {
          bookmark = undefined;
        }
      }
      position.resolve(value);
      timeline.retire(mapping);
    };
    try {
      for (const sink of sinks) {
        pending = sink.reanchor?.(mapping, capture) ?? null;
        if (pending) break;
      }
      if (!pending) {
        throw new Error('Accepted future input has no reanchor owner');
      }
    } catch (error) {
      pending = Promise.reject(error);
    }
    sourcePlans.discardFuture();
    player.cancelSource(primary);
    continuous = false;
    inputEnded = null;
    intactThrough = null;
    void operations.run(async () => {
      try {
        await pending;
        if (!captured) {
          throw new Error('Future-input reset had no atomic cutoff');
        }
        // The old reader is gone. Either this run was reopened, a newer command
        // owns playback, or it must stop visibly: never play without a reader.
        if (
          replacementGeneration === undefined &&
          player.status().generation === view.generation
        ) throw new Error('Future-input reset left playback without a source');
        if (replacementGeneration === player.status().generation) {
          flushState();
          emit(['player']);
        }
      } catch (error) {
        position.resolve(view.itemProgressMs);
        log.event('media_failed', {
          operation: 'future-input-reanchor',
          path: String(primary.entryId),
          error,
        });
        if (
          player.status().generation ===
            (replacementGeneration ?? view.generation)
        ) {
          player.pause();
          flushState();
          emit(['player']);
        }
      } finally {
        timeline.retire(mapping);
        if (reanchoring === work) reanchoring = undefined;
        ready.resolve();
      }
    });
    void position.promise.catch(() => {});
  };
  // The source opened for this run was cancelled and nothing replaces it.
  // A sink can still hold its dead reader, so only a new run starts input.
  const restartLostInput = () => {
    const { state, current, generation, itemProgressMs } = player.status();
    const lost = sourcePlans.playing;
    if (
      state !== 'play' || !current || reanchoring || !lost?.signal.aborted ||
      sourcePlans.playingGeneration !== generation ||
      !player.reanchorSource(generation, current.id, Math.trunc(itemProgressMs))
    ) return;
    // It was cancelled before this run ended, so nothing else retires it.
    const mapping = timelineSources.get(lost);
    if (mapping) timeline.retire(mapping);
  };
  const afterMutation = <T>(result: T): T | Promise<T> =>
    reanchoring ? reanchoring.ready.then(() => result) : result;
  // The boundary was reached without a start being allowed. Keep the queue
  // position: Play starts the successor that could not be prepared.
  const stopBeforeSuccessor = (
    plan: SuccessorPlan,
    reason: SuccessorRefusal,
  ) => {
    const outgoing = progressFacts(true);
    const result = player.applySuccessor(plan);
    if (result === 'none') return;
    captureProgress(outgoing);
    beginProgress();
    player.pause('stop');
    continuous = false;
    inputEnded = null;
    refused = undefined;
    log.event('successor_unavailable', {
      entry: plan.entryId!,
      reason,
    });
    record(
      'stop',
      undefined,
      { kind: 'internal', via: 'successor-unavailable' },
      'stop',
    );
    if (result === 'player+queue') flushQueue();
    else flushState();
    emit(result === 'player+queue' ? ['queue', 'player'] : ['player']);
  };
  const advanceContinuous = () => {
    if (!continuous) return false;
    reconcileFuture();
    while (continuous && player.canAdvanceEnded()) {
      const record = sourcePlans.admitted[0];
      if (!record) {
        if (inputEnded !== sourcePlans.playing) return true;
        const plan = successorPlan('natural');
        if (
          plan && plan.entryId !== null && refused?.after === inputEnded &&
          refused.command === commands.capture()
        ) {
          stopBeforeSuccessor(plan, refused.reason);
          return true;
        }
        if (!plan || plan.entryId !== null) {
          // Input exhaustion was committed before this later addition. The
          // completed primary still owns its full native tail; hand the new
          // successor to ordinary activation only after that sink gate passes.
          continuous = false;
          inputEnded = null;
          return false;
        }
        const outgoing = progressFacts(true);
        const result = player.applySuccessor(plan, null);
        if (result !== 'none') {
          captureProgress(outgoing);
          ownerUserId = null;
          continuous = false;
          inputEnded = null;
          if (result === 'player+queue') flushQueue();
          else flushState();
          emit(result === 'player+queue' ? ['queue', 'player'] : ['player']);
        }
        return true;
      }
      let result: AdvanceResult = 'none';
      const outgoing = progressFacts(true);
      sourcePlans.commit(record, (plan) => {
        result = player.applySuccessor(
          plan,
          record.source!.entryId,
          record.source!,
          true,
        );
        if (result !== 'none' && record.refreshed && record.media) {
          player.replaceOccurrence(record.source!.entryId, record.media);
        }
        return result !== 'none';
      });
      if (result === 'none') return true;
      captureProgress(outgoing);
      beginProgress();
      failedSources.clear();
      if (result === 'player+queue') flushQueue();
      else flushState();
      emit(result === 'player+queue' ? ['queue', 'player'] : ['player']);
      const promoted = sourcePlans.playing;
      // The sink has followed this natural transition; now drop the stale
      // input an earlier edit left behind it.
      if (promoted && promoted === intactThrough) reanchorPlaying();
      const outcome = promoted && futureOutcomes.get(promoted);
      if (promoted && outcome) {
        futureOutcomes.delete(promoted);
        applySourceOutcome(promoted, outcome);
        if (outcome !== 'eof') return true;
      }
    }
    return true;
  };
  const checkPreconditions = (
    { expectedVersion, expectedCurrentEntryId }: QueuePreconditions = {},
  ) => {
    if (expectedVersion === undefined && expectedCurrentEntryId === undefined) {
      return;
    }
    const { version } = player.queue();
    const currentEntryId = expectedCurrentEntryId === undefined
      ? undefined
      : player.status().current?.id ?? null;
    const versionChanged = expectedVersion !== undefined &&
      expectedVersion !== version;
    if (versionChanged || expectedCurrentEntryId !== currentEntryId) {
      throw new QueueConflictError(version, currentEntryId, versionChanged);
    }
  };
  const checkVersion = (expectedVersion?: number) =>
    checkPreconditions({ expectedVersion });
  function requireEntry(entryId: number): QueueMoveResult {
    const { items } = player.queue();
    const position = items.findIndex((entry) => entry.id === entryId);
    if (position < 0) {
      throw new PlaybackError('missing_entry', 'Queue entry not found');
    }
    return { entry: items[position], position };
  }
  function queueClear(source?: CommandSource, expectedVersion?: number) {
    requireOpen();
    checkVersion(expectedVersion);
    submitCommand();
    cancelAdditions();
    const outgoing = progressFacts();
    player.queueClear();
    captureProgress(outgoing);
    ownerUserId = null;
    record('queueClear', undefined, source, 'stop', true);
    flushQueue();
    // The clear also stopped the engine — both reads changed.
    emit(['queue', 'player']);
  }
  function queueClearUpcoming(
    source?: CommandSource,
    expectedVersion?: number,
  ): void | Promise<void> {
    if (player.status().current === null) {
      return queueClear(source, expectedVersion);
    }
    requireOpen();
    checkVersion(expectedVersion);
    cancelPositionalStart();
    player.queueClearUpcoming();
    record('queueClear', 'after=current', source, 'none', false, {
      after: 'current',
    });
    flushQueue();
    emit(['queue']);
    return afterMutation(undefined);
  }
  // The position tick: writes only while the engine plays ("on while play,
  // off otherwise"), so a restored play needs no extra wiring. SIGKILL
  // loses at most ~1 s of position.
  let progressTicks = 0;
  const tick = persistence === undefined && !deps.podcastProgress
    ? null
    : setInterval(() => {
      if (player.status().state === 'play') flushState();
      if (++progressTicks === 15) {
        progressTicks = 0;
        if (player.status().state === 'play') captureProgress(progressFacts());
      }
    }, 1000);
  const reports = deps.reports ?? createPlaybackReports({
    nowPlaying: deps.nowPlaying,
    library,
    sessions: deps.sessions,
    notify,
    log,
    serverRows: () => {
      const row = serverNowPlayingView();
      return row ? [row] : [];
    },
  });
  function addAnchorPosition(
    opts: QueueAddOptions,
    items: readonly QueueEntry[],
  ) {
    const where = opts.where;
    if (typeof where !== 'object' || !('afterEntry' in where)) return;
    const index = opts.clear
      ? -1
      : items.findIndex((entry) => entry.id === where.afterEntry);
    if (index < 0) throw new QueueAddAnchorError(where.afterEntry);
    return index + 1;
  }

  const commitAdd = (
    media: QueueMedia[],
    opts: QueueAddOptions = {},
    source?: CommandSource,
    firstId?: number,
    limit = defaultQueueLimit,
    replacedStart?: CommandHandle,
    submitted?: CommandHandle,
  ): QueueEntry[] | Promise<QueueEntry[]> => {
    checkSize(media.length, opts, limit);
    const size = media.length + (opts.clear ? 0 : player.queue().items.length);
    const future = opts.clear ? [] : player.queue().items;
    const currentIndex = future.findIndex((entry) =>
      entry.id === player.status().current?.id
    );
    const anchorPosition = addAnchorPosition(opts, future);
    const position = opts.where === 'next'
      ? currentIndex + 1
      : typeof opts.where === 'object' && 'position' in opts.where
      ? opts.where.position
      : anchorPosition ?? opts.position;
    const at = Math.min(
      Math.max(0, Math.trunc(position ?? future.length)),
      future.length,
    );
    opts = {
      ...opts,
      position: opts.where === undefined ? opts.position : at,
      play: opts.startPlaying && media.length > 0 || opts.play,
      playbackFromPosition: opts.startPlaying && media.length
        ? at
        : opts.playbackFromPosition,
    };
    const addition = player.planQueueAddition(media, {
      position: opts.where === 'mix'
        ? 'mix'
        : position === undefined
        ? undefined
        : at,
      firstId,
      clear: opts.clear,
      shuffle: opts.shuffle,
    });
    const commit = (
      activate: Activate,
      prepareNew: PrepareNew = (media) => media,
    ) => {
      checkVersion(opts.expectedVersion);
      checkSize(media.length, opts, limit);
      addAnchorPosition(opts, player.queue().items);
      const outgoing = opts.clear && !opts.play ? progressFacts() : undefined;
      const added = addition.commit(prepareNew(media));
      if (added === null) {
        throw new PlaybackError(
          'playback_cancelled',
          'Queue addition cancelled',
        );
      }
      if (opts.clear && !opts.play) {
        captureProgress(outgoing);
        ownerUserId = null;
      }
      if (opts.startPlaying && added.length) player.playOccurrence(added[0].id);
      else if (opts.play) player.play(opts.playbackFromPosition);
      activate(added);
      record(
        'queueAdd',
        `songs=${media.length}` + (opts.clear ? ' clear' : '') +
          (opts.play ? ' play' : '') +
          (opts.position !== undefined ? ` position=${opts.position}` : ''),
        source,
        opts.play ? 'play' : opts.clear ? 'stop' : 'none',
        opts.clear === true,
        {
          songs: media.length,
          clear: opts.clear,
          play: opts.play,
          position: opts.position,
          playbackFromPosition: opts.playbackFromPosition,
          shuffle: opts.shuffle,
        },
      );
      flushQueue();
      const types = ['queue'];
      if (opts.clear || opts.play) types.push('player');
      if (opts.shuffle !== undefined) types.push('options');
      emit(types);
      return added;
    };
    // A clear-only replacement revokes only the start present at submission,
    // never a later command waiting behind this addition's slow work.
    if (!opts.play) {
      if (opts.clear && replacedStart) cancelStart(replacedStart);
      return afterMutation(commit(() => {}));
    }
    const result = transition(
      size > 0,
      commit,
      undefined,
      opts.clear || opts.playbackFromPosition !== undefined ||
        player.status().state !== 'play'
        ? additionActivation(addition, opts)
        : undefined,
      submitted,
      { source, explicitChoice: opts.playbackFromPosition !== undefined },
    );
    return result instanceof Promise
      ? result.then(afterMutation)
      : afterMutation(result);
  };
  const resolveReference = deps.resolveQueueReference ?? createQueueResolver({
    getSong: (id) => library.getSong(id),
    getStation: () => Promise.resolve(null),
  });
  // One ordered mutation lane spans resolution, preparation and allocation.
  // Only add-and-play borrows pendingStart; ordinary adds have their own
  // lifetime, revoked by destructive queue clear/restore or engine disposal.
  let additionTail: Promise<void> | undefined;
  const orderedAddition = <T>(run: () => T | Promise<T>): T | Promise<T> => {
    const result = additionTail ? additionTail.then(run) : run();
    if (result instanceof Promise) {
      const settled = result.then(() => {}, () => {}).finally(() => {
        if (additionTail === settled) additionTail = undefined;
      });
      additionTail = settled;
    }
    return result;
  };
  const additions = new Set<AbortController>();
  const cancelAdditions = () => {
    for (const controller of additions) controller.abort();
  };
  const add = (
    resolve: (
      signal: AbortSignal,
      limit: number,
    ) => QueueMedia[] | Promise<QueueMedia[]>,
    opts: QueueAddOptions = {},
    source?: CommandSource,
    prepare = false,
  ): QueueEntry[] | Promise<QueueEntry[]> =>
    operations.runImmediate((operation) => {
      requireOpen();
      source = source && { ...source };
      checkVersion(opts.expectedVersion);
      addAnchorPosition(opts, player.queue().items);
      const replacedStart = commands.capture();
      const controller = new AbortController();
      const abort = () => controller.abort();
      operation.signal.addEventListener('abort', abort, { once: true });
      const starts = opts.startPlaying === true || opts.play === true;
      const command = starts ? submitCommand() : undefined;
      command?.signal.addEventListener('abort', abort, { once: true });
      const reservation = reserveStart(starts, controller);
      if (command) pendingStart = command;
      let limit = defaultQueueLimit;
      additions.add(controller);
      const check = () => {
        if (
          controller.signal.aborted || operations.closed ||
          command && !command.isCurrent()
        ) {
          throw new PlaybackError(
            'playback_cancelled',
            'Queue addition cancelled',
          );
        }
      };
      const finish = () => {
        operation.signal.removeEventListener('abort', abort);
        command?.signal.removeEventListener('abort', abort);
        additions.delete(controller);
        reservation?.release();
        endStart(command);
      };
      const failed = (error: unknown): never => {
        if (controller.signal.aborted) {
          throw new PlaybackError(
            'playback_cancelled',
            'Queue addition cancelled',
          );
        }
        throw error;
      };
      const allocate = (media: QueueMedia[]) => {
        check();
        const commit = (firstId?: number) => {
          check();
          checkVersion(opts.expectedVersion);
          additions.delete(controller);
          const result = commitAdd(
            media,
            opts,
            source,
            firstId,
            limit,
            replacedStart,
            command,
          );
          // The transition has acquired its own cancellation and demand now.
          reservation?.release();
          return result;
        };
        return deps.reserveQueueIds && media.length
          ? deps.reserveQueueIds(media.length).then(commit)
          : commit();
      };
      const prepared = (media: QueueMedia[]) => {
        check();
        checkSize(media.length, opts, limit);
        if (!prepare || !deps.prepareQueueMedia) return allocate(media);
        return (async () => {
          const batch: QueueMedia[] = [];
          for (const item of media) {
            batch.push(await deps.prepareQueueMedia!(item, controller.signal));
            check();
          }
          return allocate(batch);
        })();
      };
      const run = () => {
        check();
        const resolved = () => {
          check();
          checkVersion(opts.expectedVersion);
          const media = resolve(controller.signal, limit);
          return media instanceof Promise
            ? media.then(prepared)
            : prepared(media);
        };
        if (!deps.state) return resolved();
        return queueLimit().then((value) => {
          limit = value;
          return opts.shuffle === true
            ? withShuffleSettings(resolved)
            : resolved();
        });
      };
      try {
        const result = orderedAddition(run);
        if (!(result instanceof Promise)) {
          finish();
          return result;
        }
        const work = result.catch(failed).finally(finish);
        return work;
      } catch (error) {
        finish();
        return failed(error);
      }
    });
  // A terminal observation is retained until its transition commits or its
  // lease is revoked. Non-destructive commands may cancel activation preflight;
  // the engine tick then replans against the new queue instead of stranding it.
  const advanceFailedSource = (): Promise<void> => {
    if (failureWork && !failureWork.source.signal.aborted) {
      return failureWork.promise;
    }
    const source = failedSource;
    if (!source || !ownsSource(source)) {
      failedSource = null;
      return Promise.resolve();
    }
    const work = { source, promise: Promise.resolve() };
    failureWork = work;
    work.promise = operations.run(async () => {
      try {
        const command = submitCommand();
        const advance = async (): Promise<void> => {
          const view = player.status();
          const plan = player.successorPlan('failure', failedSources);
          await transition(
            plan.entryId !== null,
            (activate) => {
              if (
                !ownsSource(source) ||
                player.status().generation !== view.generation
              ) return;
              const result = activate();
              if (!result || result === 'none') return;
              failedSource = null;
              record('sourceSkip', undefined, {
                kind: 'internal',
                via: 'source-outcome',
              }, player.status().state);
              if (result === 'player+queue') flushQueue();
              else flushState();
              emit(
                result === 'player+queue' ? ['queue', 'player'] : ['player'],
              );
            },
            { signal: source.signal, isCurrent: () => ownsSource(source) },
            successorActivation(plan),
            command,
          );
        };
        await advance();
      } catch (error) {
        if (
          error instanceof PlaybackError && error.code === 'playback_cancelled'
        ) return;
        if (!ownsSource(source)) return;
        failedSource = null;
        log.event('source_exhausted', {
          entry: source.entryId,
          reason: 'activation-failed',
          attempts: recoveryForRun().attempts,
        });
        pauseAtCutoff();
        record(
          'pause',
          undefined,
          { kind: 'internal', via: 'source-outcome' },
          'pause',
        );
        flushState();
        emit(['player']);
      } finally {
        if (failureWork === work) failureWork = undefined;
      }
    });
    return work.promise;
  };
  const requireOpen = () => {
    if (operations.closed) {
      throw new PlaybackError('playback_cancelled', 'Player is closed');
    }
  };
  const applySourceOutcome = (
    source: PlaybackSource,
    outcome: SourceOutcome,
  ) => {
    const view = player.status();
    if (
      outcome !== 'eof' || view.current?.facts.kind === 'web' &&
        view.current.facts.mode !== 'finite'
    ) {
      cancelStart(commands.capture());
      if (view.current?.facts.kind === 'web') {
        failedSources.add(view.current.id);
        failedSource = source;
        void advanceFailedSource();
        return;
      }
      pauseAtCutoff();
      record(
        'pause',
        undefined,
        { kind: 'internal', via: 'source-outcome' },
        'pause',
      );
      flushState();
      emit(['player']);
    }
  };
  const settings: Partial<ShuffleSettings> = {};
  let initialShuffleSettings: Promise<void> | undefined;
  function configuredShuffleMethod(value: unknown): ShuffleSettings['method'] {
    return value === 'preshuffle' || value === 'random' ? value : 'melofon';
  }
  async function shuffleMethod(): Promise<ShuffleSettings['method']> {
    if (settings.method !== undefined) return settings.method;
    const value = await deps.state?.getTyped('playback.shuffleMethod');
    return settings.method ?? configuredShuffleMethod(value);
  }
  function applyShuffleSettings() {
    player.configureShuffle({
      method: settings.method ?? 'melofon',
      reshuffleOnAdd: settings.reshuffleOnAdd ?? false,
    });
  }
  function withShuffleSettings<T>(run: () => T | Promise<T>): T | Promise<T> {
    const state = deps.state;
    if (!state) return run();
    return operations.runImmediate(async (operation) => {
      initialShuffleSettings ??= Promise.all([
        state.getTyped('playback.shuffleMethod'),
        state.getTyped('playback.reshuffleOnAdd'),
      ]).then(function loadSettings([method, reshuffle]) {
        if (operations.closed) return;
        settings.method ??= configuredShuffleMethod(method);
        settings.reshuffleOnAdd ??= reshuffle === true;
        applyShuffleSettings();
      }).catch(function forgetFailedSettingsLoad(error) {
        initialShuffleSettings = undefined;
        throw error;
      });
      await initialShuffleSettings;
      operation.signal.throwIfAborted();
      return run();
    });
  }

  function applyOptions(
    { repeat, consume, shuffle, crossfadeMs }: PlaybackOptionsPatch,
    source?: CommandSource,
  ): string[] {
    const saveState = repeat !== undefined || consume !== undefined ||
      shuffle !== undefined;
    if (repeat !== undefined) {
      player.setRepeat(repeat);
      record('repeat', `repeat=${repeat}`, source, 'none', false, { repeat });
    }
    if (consume !== undefined) {
      player.setConsume(consume);
      record('consume', `consume=${consume}`, source, 'none', false, {
        consume,
      });
    }
    if (shuffle !== undefined) {
      player.setShuffle(shuffle);
      record('shuffle', `shuffle=${shuffle}`, source, 'none', false, {
        shuffle,
      });
    }
    if (crossfadeMs !== undefined) {
      player.setCrossfade(crossfadeMs);
      persistence?.saveCrossfade?.(crossfadeMs);
      record(
        'crossfade',
        `crossfade_ms=${crossfadeMs}`,
        source,
        'none',
        false,
        {
          crossfadeMs,
        },
      );
    }
    if (saveState) flushState();
    return crossfadeMs !== undefined
      ? ['options', 'player']
      : saveState
      ? ['options']
      : [];
  }

  function patchOptions(
    opts: PlaybackOptionsPatch,
    source: CommandSource | undefined,
    publish: (change: (types: string[]) => void) => void | Promise<void>,
  ): void | Promise<void> {
    requireOpen();
    if (opts.crossfadeMs !== undefined) crossfadeFrames(opts.crossfadeMs);
    const changesModes = opts.repeat !== undefined ||
      opts.consume !== undefined ||
      opts.shuffle !== undefined;
    const command = changesModes ? submitCommand() : undefined;
    function publishOptions() {
      requireOpen();
      if (command && !command.isCurrent()) {
        throw new PlaybackError(
          'playback_cancelled',
          'Shuffle command cancelled',
        );
      }
      const result = publish(function changeOptions(types) {
        emit([...types, ...applyOptions(opts, source)]);
      });
      if (changesModes) {
        return result
          ? result.then(() => afterMutation(undefined))
          : afterMutation(undefined);
      }
      return result;
    }
    return opts.shuffle === undefined
      ? publishOptions()
      : withShuffleSettings(publishOptions);
  }

  function publishDirect(change: (types: string[]) => void) {
    change([]);
  }
  const unsubscribeShuffle = deps.state?.onChange?.(
    function shuffleSettingChanged(key, value) {
      if (key === 'playback.reshuffleOnAdd') {
        settings.reshuffleOnAdd = value === 'true';
        if (settings.method !== undefined) applyShuffleSettings();
        return;
      }
      if (key !== 'playback.shuffleMethod') return;
      const method = configuredShuffleMethod(value);
      if (settings.method === method) return;
      settings.method = method;
      if (player.status().shuffle) submitCommand();
      applyShuffleSettings();
      if (player.status().shuffle) {
        flushState();
        emit(['options']);
      }
    },
  );
  const unsubscribeProgress = deps.podcastProgress?.subscribe(
    function progressChanged(identity) {
      const records = sourcePlans.reading
        ? [sourcePlans.reading, ...sourcePlans.admitted]
        : sourcePlans.admitted;
      if (
        !records.some((record) =>
          preparationDependsOnProgress(record, identity)
        )
      ) {
        return;
      }
      preparationContext = Object.freeze({ ownerUserId, token: Symbol() });
      // This only invalidates future readers. Accepted PCM uses the existing
      // synchronous fence and operation-owned authoritative-cutoff reanchor.
      reconcileFuture();
    },
  );
  return {
    attachSink(sink) {
      requireOpen();
      if (sink) sinks.add(sink);
      const detach = player.attachSink();
      return () => {
        if (sink) sinks.delete(sink);
        detach();
      };
    },
    preparationState: (after) => ({
      command: commands.capture(),
      generation: player.status().generation,
      plan: successorPlan('natural', after),
      context: sourceContext(),
    }),
    prepareNextSource: (after) =>
      operations.runImmediate((): NextSource | Promise<NextSource> => {
        requireOpen();
        const tail = sourcePlans.admitted.at(-1)?.source ?? sourcePlans.playing;
        const plan = tail === after && ownsSource(after)
          ? successorPlan('natural', after)
          : null;
        if (!plan) return { status: 'unavailable', reason: 'superseded' };
        const command = commands.capture();
        if (!command?.isCurrent()) {
          return plan.entryId === null
            ? { status: 'end' }
            : { status: 'unavailable', reason: 'unauthorized' };
        }
        const record = sourcePlans.prepare(plan, command, after);
        const resolved = (
          selected: Awaited<SourcePreparation['ready']>,
        ): NextSource => {
          if (!sourcePlans.validate(record)) {
            throw new PlaybackError(
              'playback_cancelled',
              'Read source superseded',
            );
          }
          if (!selected) return { status: 'end' };
          const read = Object.freeze({
            source: selected.source,
            entry: Object.freeze({
              ...selected.media,
              id: selected.source.entryId,
            }),
          });
          reads.set(read, record);
          return { status: 'read', read };
        };
        return record.ready instanceof Promise
          ? record.ready.then(resolved)
          : resolved(record.ready);
      }),
    admitSource(read) {
      const record = reads.get(read);
      if (!record || !sourcePlans.admit(record)) return false;
      reads.delete(read);
      continuous = true;
      inputEnded = null;
      return true;
    },
    sourceAccepted(source, frames) {
      const mapping = timelineSources.get(source);
      return ownsSource(source) && !!mapping &&
        timeline.accept(mapping, frames);
    },
    overlapSource(source, frames) {
      const mapping = timelineSources.get(source);
      if (
        !ownsSource(source) || source === sourcePlans.playing ||
        !mapping || !timeline.overlap(mapping, frames)
      ) return false;
      return player.sourcePosition(
        source,
        timeline.position(mapping)!.positionMs,
        0,
      );
    },
    beginSourceInput(source) {
      const mapping = timelineSources.get(source);
      return ownsSource(source) && mapping ? timeline.admitting(mapping) : null;
    },
    reviseSourceCompletion(source, receipt) {
      const mapping = timelineSources.get(source);
      return ownsSource(source) && mapping
        ? timeline.revise(mapping, receipt)
        : null;
    },
    finishSources(after) {
      const tail = sourcePlans.admitted.at(-1)?.source ?? sourcePlans.playing;
      if (
        tail !== after || !ownsSource(after) ||
        successorPlan('natural', after)?.entryId !== null &&
          !sourcePlans.terminal(after)
      ) return false;
      continuous = true;
      inputEnded = after;
      advanceContinuous();
      return true;
    },
    stopAfterSource(after, reason) {
      // Without input prepared ahead, the ordinary transition owns the boundary.
      if (!continuous || !ownsSource(after)) return false;
      sourcePlans.discardFuture(
        sourcePlans.admitted.findIndex(({ source }) => source === after) + 1,
      );
      refused = { after, reason, command: commands.capture() };
      inputEnded = after;
      advanceContinuous();
      return true;
    },
    bindSource(source, streamId, epoch) {
      if (!ownsSource(source) || timelineSources.has(source)) return null;
      if (source !== sourcePlans.playing) {
        const primary = sourcePlans.playing &&
          timelineSources.get(sourcePlans.playing);
        if (
          !primary || primary.streamId !== streamId || primary.epoch !== epoch
        ) return null;
      }
      const mapping = timeline.begin({
        streamId,
        epoch,
        entryId: source.entryId,
        generation: source.generation,
        originMs: source.startMs,
      });
      timelineSources.set(source, mapping);
      source.signal.addEventListener('abort', () => {
        // Reader cleanup does not retire the sink's run-wide bookmark authority.
        // A successor is bound before it plays, so compare with the run it
        // plays in, not with the one it was bound in.
        if (
          cutting !== mapping &&
          (source !== sourcePlans.playing || operations.closed ||
            player.status().generation !== sourcePlans.playingGeneration)
        ) {
          timeline.retire(mapping);
        }
      }, { once: true });
      return mapping;
    },
    sourceProgress(source, progress) {
      const mapping = timelineSources.get(source);
      if (!ownsSource(source) || !mapping) return false;
      const previous = timeline.position(mapping)!;
      if (!timeline.observe(mapping, progress)) return false;
      let metadataChanged = false;
      if (sourcePlans.playing === source) {
        for (const metadata of timeline.scheduledMetadata(mapping)) {
          metadataChanged = player.sourceMetadata(source, metadata, true) ||
            metadataChanged;
        }
      }
      const rate = player.status().playbackRate;
      const accepted = player.sourcePosition(
        source,
        timeline.position(mapping)!.positionMs,
        progress.status === 'scheduled' &&
          progress.sourceFrames > previous.sourceFrames
          ? 1
          : 0,
      );
      if (accepted && metadataChanged) {
        flushQueue();
        emit(['queue', 'nowPlaying', 'player']);
      } else if (accepted && rate !== player.status().playbackRate) {
        emit(['player']);
      }
      return accepted;
    },
    sealSource(source, target) {
      const mapping = timelineSources.get(source);
      return ownsSource(source) && !!mapping && timeline.seal(mapping, target);
    },
    sourceCompatibilityRemaining: (source) =>
      player.sourceCompatibilityRemaining(source),
    completeSource: (source, receipt) =>
      operations.run(async () => {
        const mapping = timelineSources.get(source);
        if (
          !ownsSource(source) || !mapping ||
          !timeline.complete(mapping, receipt) ||
          !player.sourceComplete(source)
        ) return false;
        const current = player.status().current;
        if (
          sourcePlans.playing === source && current?.facts.kind === 'song' &&
          (queueDuration(current) ?? 0) <= 0
        ) {
          // Matching sink completion terminates an unknown-length catalog
          // source, but never grants natural advancement or consumes it.
          player.pause('stop');
          record(
            'stop',
            undefined,
            { kind: 'internal', via: 'source-end' },
            'stop',
          );
          flushState();
          emit(['player']);
        }
        advanceContinuous();
        await new Promise<void>((resolve) => {
          source.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
          if (source.signal.aborted) resolve();
        });
        // Abort fires within the synchronous core mutation. This continuation
        // follows its persistence publication and notification, never precedes it.
        return true;
      }),
    openSource: (entryId, generation) => {
      if (operations.closed) return null;
      if (needsCapacity() && !deps.capacity!.authority()()) return null;
      const source = player.openSource(entryId, generation);
      if (source) {
        sourcePlans.playingSource(source);
      }
      return source;
    },
    sourcePlanView: () => ({
      reading: sourcePlans.reading?.source ?? null,
      playing: sourcePlans.playing?.signal.aborted ? null : sourcePlans.playing,
    }),
    cancelSource(source) {
      if (operations.closed) return;
      const version = player.queue().version;
      const rate = player.status().playbackRate;
      player.cancelSource(source);
      if (player.queue().version !== version) {
        flushQueue();
        emit(['queue', 'nowPlaying']);
      }
      if (rate !== player.status().playbackRate) emit(['player']);
    },
    sourceAudio(source, durationMs) {
      if (operations.closed) return;
      if (
        player.sourceAudio(source, durationMs) && ownsSource(source)
      ) {
        recoveryForSource(source).audioMs += durationMs;
      }
    },
    retrySource: (source, reason, cancellation) =>
      operations.run(async () => {
        const signal = cancellation
          ? AbortSignal.any([source.signal, cancellation])
          : source.signal;
        const media = source === sourcePlans.playing
          ? player.status().current
          : sourcePlans.admitted.find((record) => record.source === source)
            ?.media;
        if (
          signal.aborted || !ownsSource(source) ||
          media?.facts.kind !== 'web'
        ) return false;
        const run = recoveryForSource(source);
        const backoff =
          await deps.state?.getTyped('playback.source.retryBackoffMs') ??
            recoverySettings.retryBackoffMs.default;
        const reset = Number(
          await deps.state?.getTyped('playback.source.retryResetAudioMs') ??
            recoverySettings.retryResetAudioMs.default,
        );
        if (
          signal.aborted || !ownsSource(source) ||
          sourceRecovery.get(source) !== run
        ) return false;
        if (run.audioMs >= reset) {
          run.attempts = 0;
          if (sourcePlans.playing === source) failedSources.clear();
        }
        run.audioMs = 0;
        const delays = backoff as number[];
        if (run.attempts >= delays.length) {
          log.event('source_exhausted', {
            entry: source.entryId,
            reason,
            attempts: run.attempts,
          });
          return false;
        }
        const waitMs = delays[run.attempts++];
        log.event('source_retry', {
          entry: source.entryId,
          reason,
          attempt: run.attempts,
          waitMs,
        });
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
          };
          const timer = setTimeout(finish, waitMs);
          signal.addEventListener('abort', finish, { once: true });
          if (signal.aborted) finish();
        });
        return !signal.aborted && ownsSource(source) &&
          sourceRecovery.get(source) === run;
      }),
    reportSourceMetadata(source, metadata, sourceFrame) {
      const mapping = timelineSources.get(source);
      if (sourceFrame !== undefined && mapping && ownsSource(source)) {
        return timeline.metadata(mapping, sourceFrame, metadata);
      }
      if (operations.closed || !player.sourceMetadata(source, metadata)) {
        return false;
      }
      flushQueue();
      emit(['queue', 'nowPlaying']);
      return true;
    },
    reportSourceOutcome(source, outcome) {
      if (operations.closed || !player.sourceOutcome(source, outcome)) {
        return false;
      }
      // A speculative failure is retained on its incarnation. It cannot pause,
      // skip, consume or discard healthy primary audio before becoming due.
      if (sourcePlans.playing !== source) futureOutcomes.set(source, outcome);
      else applySourceOutcome(source, outcome);
      return true;
    },
    expireReports: reports.expireReports,
    startReportExpiry: reports.startReportExpiry,
    reportPlaying: reports.reportPlaying,
    reportStopped: reports.reportStopped,
    reportPlayback: reports.reportPlayback,
    reportSessionPlayback: reports.reportSessionPlayback,

    play(source, authority) {
      const view = player.status();
      const index = view.current
        ? player.queue().items.findIndex((e) => e.id === view.current!.id)
        : 0;
      return transition(
        player.queue().items.length > 0,
        (activate) => {
          restartLostInput();
          player.play();
          activate();
          record('play', undefined, source, 'play');
          flushState();
          emit(['player']);
        },
        authority,
        view.state === 'play'
          ? undefined
          : existingActivation(player.queue().items, index),
        undefined,
        { source, adopt: true },
      );
    },
    playEntry(entryId, source) {
      requireOpen();
      const { position } = requireEntry(entryId);
      return transition(
        true,
        (activate, _prepareNew, fallbackId) => {
          // Another client may have removed it while the speakers got ready.
          requireEntry(entryId);
          if (fallbackId !== undefined && fallbackId !== null) {
            requireEntry(fallbackId);
          }
          if (fallbackId !== null) player.playEntry(fallbackId ?? entryId);
          activate();
          record(
            'play',
            `entryId=${entryId}`,
            source,
            player.status().state,
            false,
            { entryId },
          );
          flushState();
          emit(['player']);
        },
        undefined,
        existingActivation(player.queue().items, position, {
          traversal: 'entry',
        }),
        undefined,
        { source, explicitChoice: true },
      );
    },
    pause(source) {
      requireOpen();
      submitCommand();
      pauseAtCutoff();
      record('pause', undefined, source, 'pause');
      flushState();
      emit(['player']);
      return pauseCompletion();
    },
    stop(source) {
      requireOpen();
      submitCommand();
      // Explicit stop releases transport intent, not the bookmark. Engine stop
      // remains the terminal operation for exhaustion and end-of-queue.
      pauseAtCutoff('stop');
      record('stop', undefined, source, 'stop');
      flushState();
      emit(['player']);
      return pauseCompletion();
    },
    toggle(source) {
      const view = player.status();
      if (view.state === 'play') {
        requireOpen();
        submitCommand();
        pauseAtCutoff();
        record('toggle', undefined, source, 'pause');
        flushState();
        emit(['player']);
        return pauseCompletion();
      }
      const index = view.current
        ? player.queue().items.findIndex((e) => e.id === view.current!.id)
        : 0;
      return transition(
        player.status().state !== 'play' && player.queue().items.length > 0,
        (activate) => {
          player.toggle();
          activate();
          record('toggle', undefined, source, player.status().state);
          flushState();
          emit(['player']);
        },
        undefined,
        existingActivation(player.queue().items, index),
        undefined,
        { source, adopt: true },
      );
    },
    next(source) {
      const queue = player.queue().items;
      const next = player.traversalIndex('next');
      return transition(
        next >= 0 && next < queue.length,
        (activate, _prepareNew, fallbackId) => {
          if (fallbackId !== null) player.next(fallbackId);
          activate();
          record('next', undefined, source, player.status().state);
          flushState();
          emit(['player']);
        },
        undefined,
        existingActivation(queue, next, { traversal: 'next' }),
        undefined,
        { source },
      );
    },
    previous(source) {
      const index = player.traversalIndex('previous');
      return transition(
        player.queue().items.length > 0,
        (activate, _prepareNew, fallbackId) => {
          if (fallbackId !== null) player.previous(fallbackId);
          activate();
          record('previous', undefined, source, player.status().state);
          flushState();
          emit(['player']);
        },
        undefined,
        existingActivation(player.queue().items, index, {
          direction: -1,
          traversal: 'previous',
        }),
        undefined,
        { source },
      );
    },
    restart(source) {
      requireOpen();
      const view = player.status();
      if (!view.current) return;
      const index = player.queue().items.findIndex((e) =>
        e.id === view.current!.id
      );
      return transition(
        view.state === 'play',
        (activate) => {
          player.restart();
          activate();
          record('restart', undefined, source, player.status().state);
          flushState();
          emit(['player']);
        },
        undefined,
        existingActivation(player.queue().items, index),
        undefined,
        { source, positionMs: 0, movement: true },
      );
    },
    setShuffle: (on, source) =>
      patchOptions({ shuffle: on }, source, publishDirect),
    setConsume: (on, source) =>
      patchOptions({ consume: on }, source, publishDirect),
    setRepeat: (mode, source) =>
      patchOptions({ repeat: mode }, source, publishDirect),
    patchOptions,
    validateCrossfade: validateCrossfadeMs,
    setCrossfade: (ms, source) =>
      operations.runImmediate(() => {
        return patchOptions(
          { crossfadeMs: ms },
          source,
          function publishCrossfade(change) {
            return persistence?.publishedCommands
              ? persistence.publishedCommands.publish(() => change([])).command
              : change([]);
          },
        );
      }),
    setVolume: (opts, source) =>
      operations.runImmediate(() => {
        requireOpen();
        if (opts.volume === undefined && opts.step === undefined) return;
        const change = () => {
          requireOpen();
          const before = player.status().volume;
          player.setVolume(opts);
          const volume = player.status().volume;
          const step = volume - before;
          for (const out of outputs?.list() ?? []) {
            if (out.selected && out.linked !== false) {
              outputs?.update(out.id, {
                volume: volume === 0 ? 0 : out.volume + step,
              }, source);
            }
          }
          persistence?.saveVolume?.(volume);
          record(
            'volume',
            opts.volume !== undefined
              ? `volume=${opts.volume}`
              : `step=${opts.step}`,
            source,
            'none',
            false,
            {
              volume: opts.volume,
              step: opts.volume === undefined ? opts.step : undefined,
            },
          );
          emit(['volume']);
        };
        return persistence?.publishedCommands
          ? persistence.publishedCommands.publish(change).command
          : persistence?.changeVolume
          ? persistence.changeVolume(change)
          : change();
      }),
    seek(opts, source) {
      requireOpen();
      const view = player.status();
      const entry = view.current ?? player.queue().items[0];
      // A non-seekable source is a true no-op, including while paused/stopped:
      // no target preparation, intent change, source reopen or notification.
      if (entry && !queueCapabilities(entry).seekable) return true;
      const index = view.current
        ? player.queue().items.findIndex((e) => e.id === view.current!.id)
        : 0;
      return transition(
        player.queue().items.length > 0,
        (activate) => {
          const ok = player.seek(opts);
          activate();
          if (ok) {
            record(
              'seek',
              opts.positionMs !== undefined
                ? `position_ms=${Math.trunc(opts.positionMs)}`
                : `seek_ms=${opts.seekMs ?? 0}`,
              source,
              'play',
              false,
              {
                position_ms: opts.positionMs === undefined
                  ? undefined
                  : Math.trunc(opts.positionMs),
                seek_ms: opts.positionMs === undefined
                  ? opts.seekMs ?? 0
                  : undefined,
              },
            );
            flushState();
            emit(['player']);
          }
          return ok;
        },
        undefined,
        view.state === 'stop'
          ? existingActivation(player.queue().items, index)
          : undefined,
        undefined,
        { source, positionMs: opts.positionMs ?? 0, movement: true },
      );
    },
    queueAdd(songs, opts = {}, source) {
      return add(() => songs.map(catalogMedia), opts, source, !!deps.state);
    },
    queueAddSources(media, opts, source) {
      return add(
        () => media,
        opts,
        source,
        !!deps.state || media.some((item) => item.facts.kind === 'web'),
      );
    },
    async queueAddReferences(references, opts, source) {
      source = source && { ...source };
      return await add(
        async (signal, limit) => {
          const media: QueueMedia[] = [];
          for (const input of references) {
            const expanded = deps.expandQueueReference
              ? await deps.expandQueueReference(input, source?.user, limit)
              : input.kind === 'song' || input.kind === 'station' ||
                  input.kind === 'episode' || input.kind === 'url'
              ? [input]
              : [];
            if (!expanded.length && !deps.expandQueueReference) {
              throw new PlaybackError('missing_reference', 'Media not found');
            }
            checkSize(media.length + expanded.length, opts ?? {}, limit);
            for (const reference of expanded) {
              if (reference.kind === 'url') {
                let url: URL;
                try {
                  url = new URL(reference.url);
                } catch {
                  throw new PlaybackError(
                    'invalid_reference',
                    'Invalid media URL',
                  );
                }
                if (
                  !['http:', 'https:'].includes(url.protocol) || url.username ||
                  url.password
                ) {
                  throw new PlaybackError(
                    'invalid_reference',
                    'Invalid media URL',
                  );
                }
              }
              const item = await resolveReference(reference);
              signal.throwIfAborted();
              if (!item) {
                throw new PlaybackError(
                  'missing_reference',
                  'Media not found',
                );
              }
              if (
                reference.kind === 'episode' &&
                !await deps.hasEpisodeCopy?.(reference.id)
              ) {
                throw new PlaybackError(
                  'episode_not_downloaded',
                  'Episode has no downloaded copy',
                );
              }
              signal.throwIfAborted();
              media.push(item);
            }
          }
          return media;
        },
        opts,
        source,
        true,
      );
    },
    queueRemove(entryId, preconditions, source) {
      requireOpen();
      checkPreconditions(preconditions);
      const { position: index } = requireEntry(entryId);
      const view = player.status();
      const current = view.current?.id === entryId;
      const future = player.queue().items.filter((entry) =>
        entry.id !== entryId
      );
      if (!current) {
        cancelPositionalStart();
        player.queueRemove(entryId);
        record('queueRemove', `entryId=${entryId}`, source, 'none', false, {
          entryId,
        });
        flushQueue();
        emit(['queue']);
        return afterMutation(undefined);
      }
      return transition(
        current && view.state === 'play' && index < future.length,
        (activate) => {
          // Preparation may await receiver/source facts; the observed revision
          // is checked again at the actual mutation, before any state changes.
          checkPreconditions(preconditions);
          requireEntry(entryId);
          player.queueRemove(entryId);
          activate();
          record(
            'queueRemove',
            `entryId=${entryId}`,
            source,
            current ? player.status().state : 'none',
            false,
            { entryId },
          );
          flushQueue();
          emit(current ? ['queue', 'player'] : ['queue']);
        },
        undefined,
        existingActivation(future, index),
        undefined,
        { source },
      );
    },
    queueMove(entryId, destination, preconditions, source) {
      requireOpen();
      // No await between checking the observed snapshot and applying the move.
      checkPreconditions(preconditions);
      requireEntry(entryId);
      cancelPositionalStart();
      player.queueMove(entryId, destination);
      // Reanchor readiness can outlive this queue version.
      const moved = structuredClone(requireEntry(entryId));
      const position = destination === 'next' ? moved.position : destination;
      record(
        'queueMove',
        `entryId=${entryId} position=${position}`,
        source,
        'none',
        false,
        { entryId, position },
      );
      flushQueue();
      emit(['queue']);
      return afterMutation(moved);
    },
    queueClear,
    queueClearUpcoming,

    queueCopyView() {
      const view = player.status();
      const items = player.queue().items;
      const snapshot: QueueCopySnapshot = structuredClone({
        items: items.map((entry) => {
          const { id: _id, ...media } = entry;
          return media;
        }),
        currentIndex: view.current
          ? items.findIndex((entry) => entry.id === view.current!.id)
          : null,
        positionMs: view.itemProgressMs,
        repeat: view.repeat,
        consume: view.consume,
      });
      return { ...snapshot, position: bookmarkPosition() };
    },
    queueCopied(targetId, source) {
      requireOpen();
      record('queueCopy', `targetId=${targetId}`, source);
      flushState();
      emit(['player']);
    },
    queueImport: (capture, opts, source, publish) =>
      operations.run(async (operation) => {
        requireOpen();
        source = source && { ...source };
        checkVersion(opts.expectedVersion);
        const { position: receipt, ...facts } = capture;
        const snapshot = structuredClone(facts);
        const controller = new AbortController();
        const abort = () => controller.abort();
        operation.signal.addEventListener('abort', abort, { once: true });
        const replace = opts.mode === 'replace';
        const starts = snapshot.items.length > 0 &&
          (opts.startPlaying === true ||
            replace && player.status().state === 'play');
        const command = replace || opts.startPlaying
          ? submitCommand()
          : undefined;
        command?.signal.addEventListener('abort', abort, { once: true });
        const reservation = reserveStart(starts, controller);
        if (command) pendingStart = command;
        additions.add(controller);
        const check = () => {
          if (
            operations.closed || controller.signal.aborted ||
            command && !command.isCurrent()
          ) {
            throw new PlaybackError(
              'playback_cancelled',
              'Queue copy cancelled',
            );
          }
        };
        try {
          await orderedAddition(async () => {
            check();
            if (receipt) {
              const position = await abortable(receipt, controller.signal);
              if (position !== undefined) snapshot.positionMs = position;
              check();
            }
            const limit = await queueLimit();
            check();
            checkSize(snapshot.items.length, { clear: replace }, limit);
            const firstId = snapshot.items.length && deps.reserveQueueIds
              ? await deps.reserveQueueIds(snapshot.items.length)
              : undefined;
            check();
            checkVersion(opts.expectedVersion);
            const previous = player.status();
            const future = replace ? [] : player.queue().items;
            const currentIndex = future.findIndex((entry) =>
              entry.id === previous.current?.id
            );
            const position = opts.where === 'next'
              ? currentIndex + 1
              : typeof opts.where === 'object'
              ? opts.where.position
              : future.length;
            const at = Math.min(
              Math.max(0, Math.trunc(position)),
              future.length,
            );
            const items = [
              ...existingOccurrences(future.slice(0, at)),
              ...newOccurrences(snapshot.items),
              ...existingOccurrences(future.slice(at)),
            ];
            const index = replace ? snapshot.currentIndex ?? 0 : at;
            const commit = (activate: Activate, prepareNew: PrepareNew) => {
              checkVersion(opts.expectedVersion);
              checkSize(snapshot.items.length, { clear: replace }, limit);
              return publish(() => {
                // Registry publication may itself wait. Consume only this
                // submitted command at the actual synchronous mutation boundary.
                check();
                checkVersion(opts.expectedVersion);
                checkSize(snapshot.items.length, { clear: replace }, limit);
                const outgoing = replace && !starts
                  ? progressFacts()
                  : undefined;
                if (replace) player.queueClear();
                const added = snapshot.items.length
                  ? player.queueAddSources(
                    prepareNew(snapshot.items),
                    at,
                    firstId,
                  )
                  : [];
                if (replace) {
                  player.restore({
                    queue: added,
                    version: player.queue().version,
                    currentIndex: snapshot.currentIndex ?? (starts ? 0 : null),
                    positionMs: snapshot.positionMs,
                    state: starts
                      ? 'play'
                      : snapshot.currentIndex === null
                      ? 'stop'
                      : 'pause',
                    repeat: snapshot.repeat,
                    consume: snapshot.consume,
                    shuffle: previous.shuffle,
                  });
                } else if (opts.startPlaying && added.length) player.play(at);
                activate(added);
                if (replace && !starts) {
                  captureProgress(outgoing);
                  ownerUserId = player.status().current
                    ? selectionOwner(source)
                    : null;
                  beginProgress();
                }
                record(
                  'queueCopy',
                  `mode=${opts.mode}`,
                  source,
                  replace || opts.startPlaying ? player.status().state : 'none',
                  replace,
                );
                flushQueue();
                emit(
                  replace
                    ? ['queue', 'player', 'options']
                    : opts.startPlaying
                    ? ['queue', 'player']
                    : ['queue'],
                );
              });
            };
            const work = command
              ? transition(
                starts,
                commit,
                undefined,
                { entry: items[index], items },
                command,
                {
                  source,
                  positionMs: replace ? snapshot.positionMs : undefined,
                },
              )
              : commit(() => {}, (media) => media);
            reservation?.release();
            await work;
            await afterMutation(undefined);
          });
        } catch (error) {
          if (controller.signal.aborted) {
            throw new PlaybackError(
              'playback_cancelled',
              'Queue copy cancelled',
            );
          }
          throw error;
        } finally {
          operation.signal.removeEventListener('abort', abort);
          command?.signal.removeEventListener('abort', abort);
          additions.delete(controller);
          reservation?.release();
          endStart(command);
        }
      }),

    advanceEnded() {
      if (operations.closed) return;
      return operations.runImmediate(() => {
        if (advanceContinuous()) return;
        if (failedSource) {
          // Source outcomes start this work before the next tick. Its captured
          // receipt, not the pending-start flag, represents publication/cleanup.
          if (failureWork?.source === failedSource) return failureWork.promise;
          if (!pendingStart) return advanceFailedSource();
          return;
        }
        if (pendingStart) return;
        const view = player.status();
        const captured = commands.capture();
        if (
          captured?.isCurrent() && sourcePlans.playing &&
          ownsSource(sourcePlans.playing) &&
          view.current && !view.capabilities.live
        ) {
          sourcePlans.prepare(successorPlan('natural')!, captured);
        }
        if (!player.canAdvanceEnded()) return;
        const command = sourcePlans.reading?.command ?? submitCommand();
        const advance = (): void | Promise<void> => {
          const view = player.status();
          const plan = player.successorPlan('natural');
          const commit = (activate: Activate) => {
            if (player.status().generation !== view.generation) return;
            const result = activate();
            if (!result || result === 'none') return;
            failedSources.clear();
            if (result === 'player+queue') flushQueue();
            else flushState();
            emit(result === 'player+queue' ? ['queue', 'player'] : ['player']);
          };
          return Promise.resolve(
            transition(
              true,
              commit,
              undefined,
              successorActivation(plan),
              command,
            ),
          );
        };
        return Promise.resolve(advance()).catch((error) => {
          // Internal transitions have no HTTP caller. Keep the bookmark/queue and
          // publish a paused clock; an explicit newer command always wins.
          if (
            error instanceof PlaybackError &&
            error.code === 'playback_cancelled'
          ) return;
          if (
            !operations.closed && player.status().state === 'play' &&
            !pendingStart
          ) {
            pauseAtCutoff();
            record('pause', undefined, {
              kind: 'internal',
              via: 'playback-target-loss',
            }, 'pause');
            flushState();
            emit(['player']);
          }
        });
      });
    },

    restore: (snapshot) => {
      function restorePlayer() {
        return operations.runImmediate(() => {
          requireOpen();
          cancelAdditions();
          const command = submitCommand();
          const index = snapshot.currentIndex ?? 0;
          const candidate = snapshot.queue[index];
          const prepareUrl = deps.prepareQueueMedia &&
            candidate?.facts.kind === 'web' &&
            candidate.facts.mode === 'unknown';
          const commit = (restored = snapshot, activate?: Activate) => {
            player.restore(restored);
            activate?.();
            ownerUserId = restored.ownerUserId ?? null;
            beginProgress();
            record(
              'restore',
              undefined,
              { kind: 'internal', via: 'restore' },
              restored.state,
            );
            announcedCommander = commander;
            announcedQueueVersion = player.queue().version;
            if (restored.queueChanged) flushQueue();
            emit(['queue', 'player', 'options']);
          };
          if (
            snapshot.state !== 'play' || !snapshot.queue.length ||
            !deps.targets && !prepareUrl && !needsCapacity()
          ) {
            return commit();
          }
          return (async () => {
            await transition(
              true,
              (activate) => {
                commit(snapshot, activate);
              },
              undefined,
              existingActivation(snapshot.queue, index),
              command,
              { restore: true },
            );
          })().catch(
            (error) => {
              requireOpen();
              if (!command.isCurrent()) {
                throw new PlaybackError(
                  'playback_cancelled',
                  'Restore cancelled',
                );
              }
              if (
                error instanceof PlaybackError &&
                  error.code === 'target_unavailable' ||
                error instanceof PlaybackError && error.code === 'no_target'
              ) commit({ ...snapshot, state: 'pause' });
              else if (prepareUrl && !(error instanceof PlaybackError)) {
                log.event('media_failed', {
                  operation: 'prepare-restored-source',
                  path: String(candidate.id),
                  error,
                });
                commit({ ...snapshot, state: 'pause' });
              } else throw error;
            },
          );
        });
      }
      return snapshot.shuffle
        ? withShuffleSettings(restorePlayer)
        : restorePlayer();
    },

    returnWithheld(complete = true) {
      return operations.run(async ({ signal }) => {
        if (!player.withheldEntries().length) return false;
        const found: QueueEntry[] = [];
        const missing: QueueSnapshot['items'] = [];
        for (const entry of player.withheldEntries()) {
          const media = await resolveReference(entry.reference);
          signal.throwIfAborted();
          if (media) found.push({ ...media, id: entry.id });
          else missing.push(entry);
        }
        // A start is planned for the queue as it is. This change is nobody's
        // command, so it waits for the start instead of cancelling it.
        while (pendingStart) {
          startEnded ??= Promise.withResolvers();
          await startEnded.promise;
        }
        signal.throwIfAborted();
        // A cleared or replaced queue has given them up meanwhile.
        if (!player.returnWithheld(found, complete)) {
          return player.withheldEntries().length > 0;
        }
        if (complete) {
          for (const entry of missing) logRestoreMissing(log, entry);
        }
        flushQueue();
        if (found.length) emit(['queue', 'player']);
        await afterMutation(undefined);
        return player.withheldEntries().length > 0;
      });
    },

    checkpoint: flushState,
    playerView: () => player.status(),
    playerSnapshot,
    shuffleMethod,
    queueView: () => player.queue(),
    queuePageView: ({ view, offset, limit }) => {
      const { version, items } = player.queue();
      const currentEntryId = player.status().current?.id ?? null;
      const currentIndex = currentEntryId === null
        ? 0
        : items.findIndex((entry) => entry.id === currentEntryId);
      const startIndex = view === 'all' ? 0 : Math.max(0, currentIndex);
      return {
        version,
        currentEntryId,
        startIndex,
        total: items.length - startIndex,
        items: items.slice(startIndex + offset, startIndex + offset + limit),
      };
    },
    lastCommand: () => last,

    serverNowPlayingView,
    nowPlayingView: reports.nowPlayingView,

    close() {
      if (closeWork) return closeWork;
      const completion = Promise.withResolvers<void>();
      closeWork = completion.promise;
      unsubscribeProgress?.();
      captureProgress(progressFacts());
      // Fence intake before cancellation can synchronously reenter the player.
      const settled = operations.close();
      const prepared = sourcePlans.close();
      cancelStart(commands.capture());
      cancelAdditions();
      activeReservation?.release();
      activeReservation = undefined;
      // Revoke a parked source even if its boot is being closed separately.
      if (sourcePlans.playing) player.cancelSource(sourcePlans.playing);
      unsubscribeOutputs?.();
      unsubscribeShuffle?.();
      if (tick !== null) clearInterval(tick);
      void Promise.all([
        settled,
        prepared,
        deps.reports === undefined ? reports.close() : undefined,
      ]).then(() => {
        timeline.close();
        completion.resolve();
      }, completion.reject);
      return closeWork;
    },
  };
}
