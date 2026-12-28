// src/player.ts — app.player / app.outputs: the server-side player engine
// (the OwnTone control plane). One restart-transparent queue,
// play/pause/stop state, player volume, and the outputs list. The outputs
// list starts EMPTY — no dummy sink; a boot registers real outputs
// (app.outputs.register, M6: Chromecast / AirPlay / FS) and an empty list is
// the truth, not a placeholder. Hats (OwnTone JSON, later the Melofon UI)
// drive this engine; they never hold player state themselves. The engine
// emits nothing itself — app.playback commands do (core owns the hub).
//
// Physical sinks project only scheduled real-source frames, holding the commanded
// origin before first presentation and across starvation. Without a physical sink
// the existing monotonic engine clock remains. Completion requires EOF plus
// matching native scheduled completion. Engine-only source callers retain their
// legacy accepted-duration clock. advanceEnded()
// (driven by the playback core's clock) replays/advances/drops/stops per the
// repeat/consume modes — "no auto-advance" was fine for a queue-less mirror,
// it is a lie with boots attached (HA extrapolates past the end).
import type { SongRow } from './library.ts';
import type { PublishedCommandPort } from './save-receipt.ts';
import { crossfadeFrames } from './playback-mix.ts';
import {
  catalogMedia,
  isWebReference,
  queueCapabilities,
  queueDuration,
  type QueueEntry,
  type QueueMedia,
  type QueueReference,
  type QueueSnapshot,
  type SourceMetadata,
} from './queue-source.ts';
export type { QueueEntry } from './queue-source.ts';
import {
  type WithheldQueue,
  withholdEntries,
  withWithheld,
} from './withheld-queue.ts';
import type { Notify } from './notify.ts';
import type { State } from './state.ts';
import type { SettingValue } from './settings-schema.ts';
import { SpeakerError } from './speaker-errors.ts';
import { outputPlayerId } from './player-outputs.ts';
import { planSourceFailure } from './source-recovery.ts';
import { createRandomSource, type RandomSource } from './random-source.ts';
import {
  fisherYates,
  mixInto,
  orderAfterShuffleOff,
  pickRandom,
  restoreOriginalOrder,
  type ShuffleMethod,
  spreadOrder,
} from './shuffle.ts';
import {
  orderedRandomCandidates,
  planPlaybackSuccessor,
  type RoundPreview,
  type SuccessorPlan,
} from './playback-successor.ts';
import { type Log, scopedLog } from './logging.ts';
import {
  CONNECTION_STRATEGIES,
  CONNECTION_STRATEGY_DEFAULT_KEY,
  type ConnectionStrategy,
  DEFAULT_CONNECTION_STRATEGY,
  requireConnectionStrategy,
} from './connection-strategy.ts';

export type PlayerState = 'play' | 'pause' | 'stop';
export type RepeatMode = 'off' | 'all' | 'single';
export interface ShuffleSettings {
  method: ShuffleMethod;
  reshuffleOnAdd: boolean;
}

/** Provenance for an engine-affecting command (plan command-provenance):
 * who asked, from where. 'http' for hat/core requests; 'internal' for
 * core-driven mutations (boot, retry, restore) with `via` naming who. */
export interface CommandSource {
  kind: 'http' | 'internal';
  /** internal only: which core component drove it ('airplay-boot', …). */
  via?: string;
  peer?: string;
  userAgent?: string;
  user?: string;
  userId?: string;
  /** X-Melofon-Client when the caller names itself (plan
   * command-provenance-wire-fix) — a Melofon header, logged as client=,
   * never an OwnTone wire field. */
  client?: string;
}

/** Internal retained provenance/intent record, never an OwnTone wire field. */
export interface LastCommand {
  /** 'seek' | 'play' | 'pause' | 'queueAdd' | 'volume' | 'restore' | … */
  kind: string;
  /** e.g. 'position_ms=30504000' — never credentials. */
  detail?: string;
  source: CommandSource;
  atMs: number;
  intent: 'play' | 'pause' | 'stop' | 'none';
  queueCleared: boolean;
}

/** Build a CommandSource from a pathfinder request view (peer +
 * user-agent + X-Melofon-Client). Core endpoints use this; the owntone
 * hat mirrors it structurally (hats never import src/). */
export function sourceFromRequest(request: {
  headers?: { get(name: string): string | null };
  remoteAddr?: { hostname?: string };
}): CommandSource {
  const userAgent = request.headers?.get('user-agent') ?? undefined;
  const client = request.headers?.get('x-melofon-client')?.trim();
  return {
    kind: 'http',
    ...(request.remoteAddr?.hostname !== undefined
      ? { peer: request.remoteAddr.hostname }
      : {}),
    ...(userAgent !== undefined ? { userAgent: userAgent.slice(0, 80) } : {}),
    ...(client ? { client: client.slice(0, 80) } : {}),
  };
}

/** What an end-of-item transition touched (the playback core emits on it). */
export type AdvanceResult = 'none' | 'player' | 'player+queue';

/** A single opened source, distinct from its occurrence and engine run.
 * Private token identity plus occurrence/generation fences callbacks; its signal
 * aborts on every discontinuity, cancellation or source-owner handoff. */
export interface PlaybackSource {
  readonly entryId: number;
  readonly generation: number;
  /** Commanded offset on first delivery, current progress on a feed handoff. */
  readonly startMs: number;
  readonly signal: AbortSignal;
}
export type SourceOutcome = 'eof' | 'transport-error' | 'decode-error';

export interface PlayerStatus {
  state: PlayerState;
  /** Stop retained a resumable position without changing the engine state. */
  stoppedAtBookmark?: true;
  crossfadeMs: number;
  repeat: RepeatMode;
  consume: boolean;
  shuffle: boolean;
  /** Independent saved player volume, 0-100. */
  volume: number;
  /** Entry the wire reports: the current one while playing/paused; null
   * when stopped (no queue-head fallback) or the queue is empty. */
  current: QueueEntry | null;
  itemLengthMs: number;
  itemProgressMs: number;
  positionAtMs: number | null;
  /** Observed source progress, not playback intent. Zero during sink buffering. */
  playbackRate: number;
  /** Retained engine clock facts, absent when stopped. A restored run's
   * historical start is unknown; reportedAtMs is the observed transition,
   * never the time of a status read. Progress still uses a monotonic clock. */
  clock: { startedAtMs: number | null; reportedAtMs: number } | null;
  /** Changes even for a same-position seek or repeat of the same occurrence. */
  generation: number;
  capabilities: { live: boolean; seekable: boolean };
}

/** The persisted engine snapshot (player_state row, minus updated_at). */
export interface PlayerStateSnapshot {
  state: PlayerState;
  /** Queue position of the current entry; null when none. */
  currentIndex: number | null;
  positionMs: number;
  /** Internal occurrence starter; playback, not the transport engine, owns it. */
  ownerUserId?: string | null;
  repeat: RepeatMode;
  shuffle: boolean;
  consume: boolean;
  randomUpcoming?: readonly number[];
  shuffleHistory?: readonly number[];
  shuffleHistoryCursor?: number;
}

/** Persistence port for restart transparency (plan restart-transparency).
 * The engine is synchronous, so saves are fire-and-forget — the adapter
 * (src/persistence.ts) serializes and logs failures. Implemented by the
 * DuckDB store; playback drives the cadence (flush on every state change,
 * 1 Hz position tick while playing). */
export interface PlayerPersistence {
  /** Atomically save occurrence references/allocator/revision and bookmark. */
  saveQueue(
    snapshot: QueueSnapshot,
    state: PlayerStateSnapshot,
    position?: Promise<number>,
  ): void;
  /** Upsert this player's state row (updated_at = now). */
  saveState(snapshot: PlayerStateSnapshot, position?: Promise<number>): void;
  /** Operator command time, separate from periodic position bookmarks. */
  saveCommand?(atMs: number): void;
  /** Player slider, independent of the playback bookmark and speaker levels. */
  saveVolume?(volume: number): void;
  saveCrossfade?(crossfadeMs: number): void;
  /** Household publication and save receipts, shared with membership/copies. */
  publishedCommands?: PublishedCommandPort;
  /** Capture a synchronous slider/speaker publication in one durable write. */
  changeVolume?(change: () => void): Promise<void>;
}

/** What restore() loads at boot: the rehydrated queue plus the snapshot. */
export interface RestoreSnapshot extends PlayerStateSnapshot {
  queue: QueueEntry[];
  nextId?: number;
  version?: number;
  queueChanged?: boolean;
  /** Saved entries which wait for the first scan. */
  withheld?: WithheldQueue;
  originalPos?: readonly (readonly [number, number])[];
}

/** Auto-resume PLAY only when the save is fresh and the environment still
 * matches (plan restart-transparency): last persist within the window in
 * both directions (a wall-clock jump makes updated_at stale or future),
 * the current track survived, and a saved-selected output exists. Anything
 * else restores PAUSE at the saved place — no 3am speaker. */
export function shouldAutoResume(opts: {
  savedState: PlayerState;
  updatedAtMs: number;
  nowMs: number;
  maxAgeMs: number;
  currentTrackPresent: boolean;
  selectedOutputPresent: boolean;
}): boolean {
  if (opts.savedState !== 'play') return false;
  const ageMs = opts.nowMs - opts.updatedAtMs;
  if (ageMs > opts.maxAgeMs || ageMs < -opts.maxAgeMs) return false;
  return opts.currentTrackPresent && opts.selectedOutputPresent;
}

function shuffleHistoryForRestore(
  saved: PlayerStateSnapshot | null,
  replacement: number | undefined,
): Pick<PlayerStateSnapshot, 'shuffleHistory' | 'shuffleHistoryCursor'> {
  const history = saved?.shuffleHistory;
  const cursor = saved?.shuffleHistoryCursor;
  if (history?.length && replacement !== undefined) {
    // Put the new current visit at the cursor before restore filters out the
    // missing visits. Keep visits after the cursor for the played record.
    const index = (cursor ?? history.length - 1) + 1;
    return {
      shuffleHistory: [
        ...history.slice(0, index),
        replacement,
        ...history.slice(index),
      ],
      shuffleHistoryCursor: index,
    };
  }
  return {
    ...(history ? { shuffleHistory: history } : {}),
    ...(cursor === undefined ? {} : { shuffleHistoryCursor: cursor }),
  };
}

export function logRestoreMissing(
  log: Log,
  { id, reference }: QueueSnapshot['items'][number],
) {
  log.event('restore_missing', {
    track: reference.kind === 'url' ? String(id) : reference.id,
  });
}

/** Build the boot-time RestoreSnapshot from the persisted rows: rehydrate
 * the queue via the library (missing tracks drop with a warn), map the
 * persisted current index onto the kept songs, and decide play-vs-pause
 * per shouldAutoResume. Without complete scan coverage a missing song is
 * withheld instead: a scan can still find it. Null when nothing can restore. */
export async function planRestore(opts: {
  queue: QueueSnapshot;
  saved: (PlayerStateSnapshot & { updatedAtMs: number }) | null;
  resolve: (reference: QueueReference) => Promise<QueueMedia | null>;
  nowMs: number;
  maxAgeMs: number;
  selectedOutputPresent: boolean;
  /** False unless scan coverage already accounts for unknown saved songs. */
  scanned?: boolean;
  log?: Log;
}): Promise<RestoreSnapshot | null> {
  const log = opts.log ?? scopedLog('player');
  const queue: QueueEntry[] = [];
  const originalPos: [number, number][] = [];
  const keptPositions: number[] = []; // original queue pos per kept song
  const unknown = new Set<number>();
  for (const [pos, entry] of opts.queue.items.entries()) {
    const media = await opts.resolve(entry.reference);
    if (media === null) {
      if (opts.scanned === false && entry.reference.kind === 'song') {
        unknown.add(entry.id);
      } else logRestoreMissing(log, entry);
      continue;
    }
    keptPositions.push(pos);
    queue.push({ ...media, id: entry.id });
    if (entry.originalPos !== undefined) {
      originalPos.push([entry.id, entry.originalPos]);
    }
  }
  const { saved } = opts;
  if (saved === null && queue.length === 0 && opts.queue.nextId === 1) {
    return null;
  }
  const savedCurrent = saved === null || saved.state === 'stop' ||
      saved.currentIndex === null
    ? undefined
    : opts.queue.items[saved.currentIndex];
  // Map the persisted current index onto the rehydrated queue: subtract
  // the missing tracks before it. The current track itself missing leaves
  // the engine at the entry that shifted into its place, position 0.
  let currentIndex: number | null = null;
  let currentTrackPresent = false;
  if (saved?.currentIndex !== null && saved?.currentIndex !== undefined) {
    const keptBefore = keptPositions.filter(
      (pos) => pos < saved.currentIndex!,
    ).length;
    currentTrackPresent = keptPositions.includes(saved.currentIndex);
    currentIndex = currentTrackPresent
      ? keptBefore
      : Math.min(keptBefore, Math.max(0, queue.length - 1));
    if (
      !currentTrackPresent && keptBefore >= queue.length &&
      opts.queue.items[saved.currentIndex]?.reference.kind === 'station'
    ) {
      currentIndex = null;
    }
  }
  const resume = saved !== null && shouldAutoResume({
    savedState: saved.state,
    updatedAtMs: saved.updatedAtMs,
    nowMs: opts.nowMs,
    maxAgeMs: opts.maxAgeMs,
    currentTrackPresent,
    selectedOutputPresent: opts.selectedOutputPresent,
  });
  const current = currentIndex === null ? undefined : queue[currentIndex];
  const { seekable } = queueCapabilities(current ?? null);
  return {
    queue,
    nextId: opts.queue.nextId,
    version: opts.queue.version +
      (queue.length !== opts.queue.items.length ? 1 : 0),
    queueChanged: queue.length !== opts.queue.items.length,
    ...(unknown.size
      ? {
        withheld: withholdEntries(
          opts.queue.items,
          unknown,
          savedCurrent &&
            { entryId: savedCurrent.id, positionMs: saved!.positionMs },
        ),
      }
      : {}),
    state: saved === null || saved.state === 'stop'
      ? 'stop'
      : resume
      ? 'play'
      : 'pause',
    currentIndex,
    positionMs: currentTrackPresent && seekable ? saved?.positionMs ?? 0 : 0,
    ...(saved?.ownerUserId === undefined
      ? {}
      : { ownerUserId: saved.ownerUserId }),
    repeat: saved?.repeat ?? 'off',
    shuffle: saved?.shuffle ?? false,
    consume: saved?.consume ?? false,
    ...(originalPos.length ? { originalPos } : {}),
    ...(saved?.randomUpcoming ? { randomUpcoming: saved.randomUpcoming } : {}),
    ...shuffleHistoryForRestore(
      saved,
      currentTrackPresent || saved?.state === 'stop' ||
        savedCurrent && unknown.has(savedCurrent.id)
        ? undefined
        : current?.id,
    ),
  };
}

interface QueueAddition {
  readonly added: readonly QueueEntry[];
  readonly items: readonly QueueEntry[];
  readonly currentIndex: number | null;
  commit(prepared: QueueMedia[]): QueueEntry[] | null;
}

function sameOccurrenceOrder(
  left: readonly QueueEntry[],
  right: readonly QueueEntry[],
): boolean {
  return left === right || left.length === right.length && left.every(
        function sameOccurrence(entry, index) {
          return entry.id === right[index].id;
        },
      );
}

export interface Player {
  status(): PlayerStatus;
  /** A physical sink requires native completion even before/after its reader.
   * Releasing the binding never reopens the current run's clock-only end gate. */
  attachSink(): () => void;
  openSource(entryId: number, generation: number): PlaybackSource | null;
  /** Reserve a future read incarnation without changing current or its gate. */
  prepareSource(
    entryId: number,
    generation: number,
    startMs?: number,
  ): PlaybackSource | null;
  /** Initial offset before the new run's reader is opened. No transport intent change. */
  initialPosition(positionMs: number): void;
  /** Claim a reserved future reader without publishing it as current. */
  admitSource(source: PlaybackSource): boolean;
  hasSource(source: PlaybackSource): boolean;
  /** Reopen the surviving current occurrence after a native future-input fence. */
  reanchorSource(
    generation: number,
    entryId: number,
    positionMs: number,
  ): boolean;
  cancelSource(source: PlaybackSource): void;
  sourceComplete(source: PlaybackSource): boolean;
  sourceCompatibilityRemaining(source: PlaybackSource): number;
  sourcePosition(
    source: PlaybackSource,
    positionMs: number,
    playbackRate: number,
  ): boolean;
  /** Only the captured paused incarnation may adopt an asynchronous cutoff. */
  freezePosition(generation: number, positionMs: number): boolean;
  /** Accepted PCM duration, reported after the sink write resolves. */
  sourceAudio(source: PlaybackSource, durationMs: number): boolean;
  sourceOutcome(source: PlaybackSource, outcome: SourceOutcome): boolean;
  sourceMetadata(
    source: PlaybackSource,
    metadata: SourceMetadata,
    scheduled?: boolean,
  ): boolean;
  canAdvanceEnded(): boolean;
  /** No-op on an empty queue (state stays 'stop'). `fromPosition` starts
   * the queue item at that 0-based index (OwnTone playback_from_position),
   * clamped into range; omitted → current (or queue head after stop). */
  play(fromPosition?: number): void;
  pause(intent?: 'pause' | 'stop'): void;
  /** Terminal reset for exhaustion. The public stop command preserves via pause. */
  stop(): void;
  toggle(): void;
  /** Move within the queue and start playback (OwnTone semantics); next past
   * the last item stops. */
  traversalIndex(direction: 'next' | 'previous'): number;
  next(fallbackId?: number): void;
  activationFallback(
    eligibleIds: readonly number[],
    chosenId: number,
    direction: number,
    wrap: boolean,
  ): readonly number[] | undefined;
  previous(fallbackId?: number): void;
  /** Reset the current song without changing play/pause; no current is a no-op. */
  restart(): void;
  setShuffle(on: boolean): void;
  configureShuffle(settings: ShuffleSettings): void;
  setConsume(on: boolean): void;
  setRepeat(mode: RepeatMode): void;
  setCrossfade(ms: number): void;
  /** Absolute `volume` wins over relative `step`; clamped 0–100. */
  setVolume(opts: { volume?: number; step?: number }): void;
  /** Absolute `positionMs` wins over relative `seekMs`; clamped to the item.
   * Targets the entry the wire reports (current, else the queue head) and
   * starts playback (OwnTone semantics). False when the queue is empty. */
  seek(opts: { positionMs?: number; seekMs?: number }): boolean;
  queue(): { version: number; items: QueueEntry[] };
  /** The queue to save, with the withheld entries in their places. */
  queueSnapshot(): QueueSnapshot;
  /** The place to save, as an index into queueSnapshot(). */
  placeSnapshot(): Pick<
    PlayerStateSnapshot,
    'state' | 'currentIndex' | 'positionMs'
  >;
  /** Saved entries which wait for a scan that can account for them. */
  withheldEntries(): QueueSnapshot['items'];
  /** Queue the entries found; only a complete scan can forget the others.
   * False when no saved entry changed. */
  returnWithheld(found: readonly QueueEntry[], complete?: boolean): boolean;
  shuffleSnapshot(): Pick<
    PlayerStateSnapshot,
    'randomUpcoming' | 'shuffleHistory' | 'shuffleHistoryCursor'
  >;
  /** Publish newly resolved facts at activation, never on station CRUD. */
  replaceOccurrence(entryId: number, media: QueueMedia): boolean;
  /** Start exactly this occurrence, independent of its current position. */
  playOccurrence(entryId: number): void;
  /** Start this occurrence from its beginning, where it stands: unlike
   * playOccurrence, the order never changes. No-op for an unknown id. */
  playEntry(entryId: number): void;
  /** Appends — or inserts at 0-based `position` (OwnTone queue add
   * semantics: omit = append). Inserting at/before the current item shifts
   * it so it stays current. */
  queueAdd(songs: SongRow[], position?: number | 'mix'): QueueEntry[];
  /** Core-only additive path for resolved media; hats retain catalog admission. */
  queueAddSources(
    media: QueueMedia[],
    position?: number | 'mix',
    firstId?: number,
  ): QueueEntry[];
  /** Plan once before source preparation; null on commit if its basis changed. */
  planQueueAddition(
    media: QueueMedia[],
    options: {
      position?: number | 'mix';
      firstId?: number;
      clear?: boolean;
      shuffle?: boolean;
    },
  ): QueueAddition;
  /** Clears the queue and stops playback. */
  queueClear(): void;
  /** Remove every entry after the current one, which keeps its lease. Without a
   * current entry nothing is "after" it: a no-op. */
  queueClearUpcoming(): void;
  /** Remove one occurrence; current advances without changing play/pause. */
  queueRemove(entryId: number): void;
  /** Final zero-based position, clamped to the end; current keeps its lease. */
  queueMove(entryId: number, destination: number | 'next'): void;
  /** End-of-item transition (the engine's clock — driven by the playback
   * core): progress at item length means the item ENDED. repeat `single`
   * replays; `all` wraps to the head past the last item; consume drops the
   * finished item and the next plays; otherwise next, stopping past the
   * last. Catalog unknown lengths never clock-end; finite web sources can end
   * on EOF after accepted PCM plays out. Live EOF is a failure, not an end. */
  advanceEnded(): AdvanceResult;
  /** Exhausted sources bypass repeat-single; failed occurrences cannot wrap. */
  advanceFailed(failed: ReadonlySet<number>): AdvanceResult;
  successorPlan(
    reason: SuccessorPlan['reason'],
    failed?: ReadonlySet<number>,
    after?: { plan: SuccessorPlan; entryId: number },
  ): SuccessorPlan;
  /** Apply exactly the prepared occurrence/effects, only in its captured revision. */
  applySuccessor(
    plan: SuccessorPlan,
    entryId?: number | null,
    prepared?: PlaybackSource,
    continuous?: boolean,
  ): AdvanceResult;
  /** Boot-time restore (plan restart-transparency): load the rehydrated
   * queue plus the persisted snapshot in one shot. main.ts decides
   * play-vs-pause per shouldAutoResume. Emits nothing and persists nothing
   * — the values came from the store, so updated_at must not bump here. */
  restore(snapshot: RestoreSnapshot): void;
}

export interface Output {
  id: string;
  name: string;
  type: string;
  selected: boolean;
  /** Canonical membership when composed with the registry. Legacy callers
   * without membership retain their player-1 selection projection. */
  playerId?: number | null;
  linked?: boolean;
  volume: number;
  /** Boot address (e.g. an AirPlay device's IP) — internal boot config,
   * never part of the OwnTone wire payload. */
  host?: string;
  /** Boot port (RAOP defaults to 7000). */
  port?: number;
  /** The raw device model string (TXT `am`, e.g. 'AppleTV3,1') — identity,
   * not a session knob: persisted, preserved across model-less
   * re-registration, and what the boot's affected-model predicate matches
   * (plan atv3-session-recycle). */
  model?: string;
  /** Adapter-acquired stable receiver identity, never an address or live fact. */
  receiverIdentity?: string;
  /** TXT `sf` bit 9: device verification. OwnTone `requires_auth`. */
  requiresAuth?: boolean;
  /** Receiver advertises password protection; never contains a credential. */
  hasPassword?: boolean;
  /** The device wants a PIN/password (OwnTone needs_auth_key on the wire);
   * set by the boot when its helper reports the auth/verification path. */
  needsAuthKey?: boolean;
  connectionStrategy: ConnectionStrategy;
}

export type OutputRegistration = Omit<Output, 'connectionStrategy'> & {
  connectionStrategy?: ConnectionStrategy;
};
export interface OutputCommand {
  kind: 'register' | 'unregister' | 'setEnabled' | 'toggle' | 'update';
  source: CommandSource;
  selection?: { id: string; selected: boolean }[];
}

export interface Outputs {
  /** Acquired hardware identity owns the entry; endpoints are only aliases. */
  identity(
    output: Pick<OutputRegistration, 'id' | 'type' | 'receiverIdentity'>,
  ): string;
  list(options?: { includeIgnored?: boolean }): Output[];
  get(id: string, options?: { includeIgnored?: boolean }): Output | null;
  /** Existing and saved AirPlay preferences take precedence over the default. */
  airplayRegistrationVolume(id: string, savedVolume?: number): number;
  ignored(): string[];
  ignore(id: string): Promise<void>;
  unignore(id: string): Promise<void>;
  /** Adds a boot's output; last-wins when the id is already registered.
   * Mutations take a provenance source like the player commands (plan
   * command-provenance): [cmd]-logged, no wire surface this round. */
  register(
    output: OutputRegistration,
    source?: CommandSource,
    lifetime?: 'observation' | 'restore',
  ): string;
  /** Restore identity/preferences without claiming a current observation. */
  restore(output: OutputRegistration, source?: CommandSource): string;
  /** Explicit configuration, never implied by selection or observation. */
  adopt(id: string): Promise<Output | null>;
  /** Cancel use and durably remove configuration. Observations may return later. */
  forget(id: string, source?: CommandSource): Promise<void>;
  /** Fences async work across removal/re-registration, not preference edits. */
  revision(id: string): number;
  /** Playback authority lifetime; advances on each real ownership change. */
  membershipRevision(id: string): number;
  lifetime(id: string): { adopted: boolean; discovered: boolean };
  /** Unknown restored reachability differs from an explicit withdrawal. */
  presence(id: string): 'observed' | 'unknown' | 'gone';
  /** Withdraw presence; adopted or selected identity/preferences remain.
   * A withdrawn temporary row is released when its last control reference ends. */
  withdraw(id: string, source?: CommandSource): void;
  ready(): Promise<void>;
  lastCommand(): OutputCommand | null;
  /** Removes a registered output; false when the id was never registered. */
  unregister(id: string, source?: CommandSource): boolean;
  /** Sets this player's members, taking requested speakers but leaving every
   * other player's unrelated members alone. False if a target is unavailable. */
  setMembers(playerId: number, ids: string[], source?: CommandSource): boolean;
  /** Legacy player-1 projection of setMembers, not household-wide selection. */
  setEnabled(ids: string[], source?: CommandSource): boolean;
  toggle(id: string, source?: CommandSource): Output | null;
  /** selected/volume/needsAuthKey are state (stored, emitted); pin is a
   * command — delivered synchronously to onCommand listeners (the boots),
   * never stored. */
  update(
    id: string,
    opts: {
      selected?: boolean;
      volume?: number;
      linked?: boolean;
      pin?: string;
      needsAuthKey?: boolean;
      requiresAuth?: boolean;
      hasPassword?: boolean;
      connectionStrategy?: ConnectionStrategy;
    },
    source?: CommandSource,
  ): Output | null;
  /** Boots receive transient PIN commands and awaited forget cancellation. */
  onCommand(
    fn: (
      id: string,
      cmd: { pin?: string; forget?: true; ignore?: true },
    ) => unknown,
  ): void | (() => void);
}

/** The adopted output remote (output_state row). Discovered-only devices
 * are session-local. Session knobs (devtype/encrypt/…) are not persisted —
 * discovery re-derives them from TXT. The model IS persisted: it is
 * identity, and the ATV3 recycle policy must survive a restart. */
export interface PersistedOutput {
  id: string;
  host?: string;
  port?: number;
  name: string;
  type: string;
  selected: boolean;
  playerId?: number | null;
  linked?: boolean;
  volume: number;
  model?: string;
  receiverIdentity?: string;
  connectionStrategy?: ConnectionStrategy;
}

/** Only adopted preferences may be saved. Explicit adoption is awaited;
 * ordinary preference updates are serialized like the player port. */
export interface OutputPersistence {
  saveOutput(row: PersistedOutput): void;
  adoptOutput?(row: PersistedOutput): Promise<void>;
  /** Forget is already published; the owner retains and reports failed saves. */
  deleteOutput?(id: string): Promise<void>;
  savedOutput?(id: string): PersistedOutput | undefined;
  ignoredOutputs?(): string[];
  setOutputIgnored?(id: string, value: boolean): Promise<void>;
}

function clampVolume(n: number): number {
  return Math.min(100, Math.max(0, Math.trunc(n)));
}

export function createPlayer(options: {
  now?: () => number;
  monotonicNow?: () => number;
  volume?: number;
  crossfadeMs?: number;
  shuffleSettings?: ShuffleSettings;
  rng?: RandomSource;
} = {}): Player {
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  let items: readonly QueueEntry[] = [];
  let version = 0;
  let nextId = 1;
  let state: PlayerState = 'stop';
  let stoppedAtBookmark = false;
  let repeat: RepeatMode = 'off';
  let consume = false;
  let shuffle = false;
  let shuffleSettings = options.shuffleSettings ?? {
    method: 'melofon',
    reshuffleOnAdd: false,
  } as const;
  const rng = options.rng ?? createRandomSource();
  const originalPos = new Map<number, number>();
  let randomUpcoming: readonly number[] = [];
  let roundHistory: number[] = [];
  let historyCursor = -1;
  const removedQueues = new WeakMap<
    readonly QueueEntry[],
    Map<number, readonly QueueEntry[]>
  >();
  const projectedPicks = new WeakMap<
    readonly QueueEntry[],
    WeakMap<readonly number[], Map<number, readonly number[]>>
  >();
  let roundPreviews = new WeakMap<readonly QueueEntry[], RoundPreview>();
  let volume = clampVolume(options.volume ?? 50);
  let crossfadeMs = options.crossfadeMs ?? 0;
  crossfadeFrames(crossfadeMs);
  let currentIndex: number | null = null;
  // Wall-clock progress: base is the frozen position; when playing, progress
  // is base + (now - startedAt).
  let baseProgressMs = 0;
  let startedAt = 0;
  let clock: PlayerStatus['clock'] = null;
  let generation = 0, sourceGeneration = 0;
  const sinks = new Set<object>();
  let sinkRequired = false;
  let scheduledProgressMs: number | null = null;
  let playbackRate = 0;
  let deliveredGeneration = -1;
  type SourceRecord = {
    token: PlaybackSource;
    controller: AbortController;
    claimed: boolean;
    outcome?: SourceOutcome;
    complete: boolean;
    legacyDrainAt: number;
    positionMs: number;
    playbackRate: number;
  };
  let source: SourceRecord | null = null;
  let withheld: {
    queue: WithheldQueue;
    generation: number;
    history?: Pick<
      PlayerStateSnapshot,
      'shuffleHistory' | 'shuffleHistoryCursor'
    >;
  } | null = null;
  const preparedSources = new Map<PlaybackSource, SourceRecord>();
  const makeSource = (entryId: number, startMs: number): SourceRecord => {
    const controller = new AbortController();
    return {
      token: Object.freeze({
        entryId,
        generation: ++sourceGeneration,
        startMs,
        signal: controller.signal,
      }),
      controller,
      claimed: false,
      complete: false,
      legacyDrainAt: monotonicNow(),
      positionMs: startMs,
      playbackRate: 0,
    };
  };
  const cancelSource = () => {
    const old = source;
    source = null;
    playbackRate = 0;
    const entry = old && items.find(({ id }) => id === old.token.entryId);
    if (
      entry?.facts.kind === 'web' && isWebReference(entry.reference) &&
      (entry.facts.streamTitle !== null || entry.facts.streamUrl !== null)
    ) {
      replaceOccurrence(entry.id, {
        reference: entry.reference,
        facts: { ...entry.facts, streamTitle: null, streamUrl: null },
      });
    }
    old?.controller.abort();
  };
  const discontinuity = () => {
    generation++;
    cancelSource();
    const prepared = [...preparedSources.values()];
    preparedSources.clear();
    for (const record of prepared) record.controller.abort();
    sinkRequired = sinks.size > 0;
    scheduledProgressMs = null;
    playbackRate = 0;
  };
  const anchor = (restart = false) => {
    const at = now();
    clock = {
      startedAtMs: restart ? at : clock?.startedAtMs ?? null,
      reportedAtMs: at,
    };
  };

  const currentEntry = (): QueueEntry | null =>
    currentIndex === null ? null : items[currentIndex] ?? null;

  function activeShuffle(): ShuffleMethod | undefined {
    return shuffle ? shuffleSettings.method : undefined;
  }

  function recordOriginalOrder() {
    originalPos.clear();
    for (const [position, entry] of items.entries()) {
      originalPos.set(entry.id, position);
    }
  }

  function rememberOriginalAdd(
    added: readonly QueueEntry[],
    positions = originalPos,
  ) {
    if (!positions.size && activeShuffle() !== 'melofon') return;
    let position = -1;
    for (const value of positions.values()) {
      position = Math.max(position, value);
    }
    for (const entry of added) positions.set(entry.id, ++position);
  }

  function clearHistory() {
    if (withheld) withheld.history = undefined;
    roundHistory = [];
    historyCursor = -1;
  }

  function clearShuffleRun() {
    randomUpcoming = [];
    clearHistory();
  }

  function rememberSelection(
    previous: number | undefined,
    selected: number | undefined,
  ) {
    const method = activeShuffle();
    if (!selected || method !== 'melofon' && method !== 'random') return;
    if (roundHistory[historyCursor] === selected) return;
    if (method === 'melofon' && roundHistory[historyCursor + 1] === selected) {
      historyCursor++;
      return;
    }
    if (previous !== undefined && roundHistory.at(-1) !== previous) {
      roundHistory.push(previous);
    }
    roundHistory.push(selected);
    if (method === 'random' && roundHistory.length > 101) {
      roundHistory = roundHistory.slice(-101);
    }
    historyCursor = roundHistory.length - 1;
  }

  function forgetHistory(ids: ReadonlySet<number>) {
    if (withheld && ids.size) withheld.history = undefined;
    let cursor = -1;
    roundHistory = roundHistory.filter(function keepVisit(visit, index) {
      if (ids.has(visit)) return false;
      if (index <= historyCursor) cursor++;
      return true;
    });
    historyCursor = cursor;
  }

  function reconcilePicks(
    pool: readonly QueueEntry[],
    picks: readonly number[],
    current: number | undefined,
  ): number[] {
    if (!pool.length) return [];
    const eligible = new Set(pool.map(({ id }) => id));
    const reconciled: number[] = [];
    let previous = current;
    for (const pick of picks) {
      if (!eligible.has(pick)) continue;
      if (pool.length > 1 && pick === previous) break;
      reconciled.push(pick);
      previous = pick;
    }
    while (reconciled.length < 8) {
      previous = pickRandom(pool, previous, rng)!.id;
      reconciled.push(previous);
    }
    return reconciled;
  }

  function refillRandom() {
    if (activeShuffle() !== 'random' || !items.length) return;
    const picks = [...randomUpcoming];
    let previous = picks.at(-1) ?? currentEntry()?.id;
    while (picks.length < 8) {
      previous = pickRandom(items, previous, rng)!.id;
      picks.push(previous);
    }
    randomUpcoming = picks;
  }

  function forgetOccurrences(ids: ReadonlySet<number>) {
    for (const id of ids) originalPos.delete(id);
    forgetHistory(ids);
    randomUpcoming = randomUpcoming.filter((pick) => !ids.has(pick));
  }

  // Pool edits preserve the valid prefix of the published pick chain. An
  // invalid pick (including repetitions inherited from a singleton) re-chains
  // the rest from the last valid pick in the new pool.
  function reconcileRandomPool() {
    if (activeShuffle() !== 'random') return;
    randomUpcoming = reconcilePicks(items, randomUpcoming, currentEntry()?.id);
  }

  // A chosen entry was heard out of turn: drop it from the picks already drawn
  // and leave it out of the redraw, unless too few others are left to choose.
  function dropDrawnPick(entryId: number) {
    if (activeShuffle() !== 'random') return;
    const others = items.filter(({ id }) => id !== entryId);
    randomUpcoming = reconcilePicks(
      others.length > 1 ? others : items,
      randomUpcoming,
      entryId,
    );
  }

  function resetRandomUpcoming() {
    randomUpcoming = [];
    refillRandom();
  }

  function ordered(entries: readonly QueueEntry[], method: ShuffleMethod) {
    if (method === 'melofon') return spreadOrder(entries, rng);
    return fisherYates(entries, rng);
  }

  function orderForShuffleChange(
    list: readonly QueueEntry[],
    index: number | null,
    on: boolean,
    positions: ReadonlyMap<number, number>,
  ): readonly QueueEntry[] {
    const method = shuffleSettings.method;
    if (shuffle === on || method === 'random') return list;
    if (!on) {
      return method === 'melofon' && positions.size
        ? orderAfterShuffleOff(list, index, positions, roundHistory)
        : list;
    }
    const split = (index ?? -1) + 1;
    return [...list.slice(0, split), ...ordered(list.slice(split), method)];
  }

  function applyShuffleChange(on: boolean, order: readonly QueueEntry[]) {
    if (shuffle === on) return;
    if (!on && shuffleSettings.method === 'melofon' && withheld) {
      // Apply the same transition to the whole saved round, including a current
      // occurrence which the catalog has not found yet. Project it onto the
      // visible queue only after deciding both orders.
      const whole = savedQueue();
      if (whole.originalPos.size) {
        const current = withheldPlace()?.entryId ?? currentEntry()?.id;
        const index = whole.items.findIndex(({ id }) => id === current);
        const unshuffled = orderAfterShuffleOff(
          whole.items,
          index < 0 ? null : index,
          whole.originalPos,
          shuffleSnapshot().shuffleHistory,
        );
        withheld.queue = {
          ...withheld.queue,
          order: unshuffled.map(({ id }) => id),
        };
        const visible = new Map(items.map((entry) => [entry.id, entry]));
        order = unshuffled.flatMap(({ id }) => visible.get(id) ?? []);
      }
    }
    shuffle = on;
    roundPreviews = new WeakMap();
    const method = shuffleSettings.method;
    if (method === 'random') {
      clearShuffleRun();
      if (on) {
        originalPos.clear();
        rememberSelection(undefined, currentEntry()?.id);
        refillRandom();
      }
      return;
    }
    if (!on) {
      if (items !== order) {
        const current = currentEntry()?.id;
        items = order;
        if (current !== undefined) {
          currentIndex = items.findIndex(({ id }) => id === current);
        }
        version++;
      }
      clearHistory();
      return;
    }
    if (method === 'melofon') {
      recordOriginalOrder();
      roundHistory = items.slice(0, (currentIndex ?? -1) + 1).map(({ id }) =>
        id
      );
      historyCursor = roundHistory.length - 1;
    } else originalPos.clear();
    items = order;
    version++;
  }

  function setShuffle(on: boolean) {
    applyShuffleChange(
      on,
      orderForShuffleChange(items, currentIndex, on, originalPos),
    );
  }

  function replaceOccurrence(entryId: number, media: QueueMedia): boolean {
    if (!items.some(({ id }) => id === entryId)) return false;
    const updated = { ...media, id: entryId };
    function withUpdatedOccurrence(entry: QueueEntry): QueueEntry {
      return entry.id === entryId ? updated : entry;
    }
    const next = items.map(withUpdatedOccurrence);
    const preview = roundPreviews.get(items);
    if (preview) {
      // Facts change, not the order or membership that owns the preview.
      roundPreviews.set(next, {
        order: preview.order,
        items: Object.freeze(preview.items.map(withUpdatedOccurrence)),
      });
    }
    items = next;
    version++;
    return true;
  }

  function roundPreview(base: readonly QueueEntry[]): RoundPreview {
    let preview = roundPreviews.get(base);
    if (!preview) {
      const next = Object.freeze(
        shuffle
          ? spreadOrder(base, rng)
          : restoreOriginalOrder(base, originalPos),
      );
      preview = { order: Object.freeze(next.map(({ id }) => id)), items: next };
      roundPreviews.set(base, preview);
    }
    return preview;
  }

  function queueAfterConsume(
    list: readonly QueueEntry[],
    removed: number,
  ): readonly QueueEntry[] {
    let byId = removedQueues.get(list);
    if (!byId) removedQueues.set(list, byId = new Map());
    let remaining = byId.get(removed);
    if (!remaining) {
      remaining = Object.freeze(list.filter(({ id }) => id !== removed));
      byId.set(removed, remaining);
    }
    return remaining;
  }

  // Read-ahead and publication share the same pick chain for this transition.
  // Weak keys keep projections only while their pool and input chain survive.
  function picksAfterSuccessor(
    plan: SuccessorPlan,
    selected: number,
  ): readonly number[] {
    const picks = plan.randomUpcoming!;
    let projections = projectedPicks.get(plan.items);
    if (!projections) {
      projectedPicks.set(plan.items, projections = new WeakMap());
    }
    let selections = projections.get(picks);
    if (!selections) projections.set(picks, selections = new Map());
    let result = selections.get(selected);
    if (!result) {
      const at = picks.indexOf(selected);
      const tail = at < 0 ? [] : picks.slice(at + 1);
      result = Object.freeze(reconcilePicks(plan.items, tail, selected));
      selections.set(selected, result);
    }
    return result;
  }

  function successorPlan(
    reason: SuccessorPlan['reason'],
    failed?: ReadonlySet<number>,
    after?: { plan: SuccessorPlan; entryId: number },
  ): SuccessorPlan {
    const list = after?.plan.items ?? Object.freeze(items);
    const currentEntryId = after?.entryId ?? currentEntry()?.id;
    const method = activeShuffle();
    const upcoming = after?.plan.randomUpcoming
      ? picksAfterSuccessor(after.plan, after.entryId)
      : Object.freeze(randomUpcoming);
    const wrap = (method === 'melofon' || !shuffle && originalPos.size > 0) &&
      repeat === 'all' &&
      reason === 'natural' && list.at(-1)?.id === currentEntryId && list.length;
    if (reason === 'failure' && method !== 'random') {
      return planSourceFailure(
        list,
        currentEntryId,
        failed ?? new Set(),
        repeat,
        consume,
        version,
      );
    }
    return planPlaybackSuccessor({
      reason,
      items: list,
      currentEntryId,
      revision: version,
      repeat,
      consume,
      failed,
      randomUpcoming: method === 'random' ? upcoming : undefined,
      itemsAfterConsume:
        method === 'random' && consume && currentEntryId !== undefined
          ? queueAfterConsume(list, currentEntryId)
          : undefined,
      roundPreview: wrap ? roundPreview(list) : undefined,
    });
  }

  function traversalIndex(direction: 'next' | 'previous'): number {
    const method = activeShuffle();
    if (direction === 'previous' && method && method !== 'preshuffle') {
      const id = roundHistory[historyCursor - 1] ?? currentEntry()?.id ??
        items[0]?.id;
      return items.findIndex((entry) => entry.id === id);
    }
    if (method === 'random') {
      const id = direction === 'next' ? randomUpcoming[0] : currentEntry()?.id;
      return items.findIndex((entry) => entry.id === id);
    }
    if (
      direction === 'next' && method === 'melofon' && repeat === 'all' &&
      currentIndex !== null && currentIndex === items.length - 1
    ) {
      const first = roundPreview(Object.freeze(items)).order[0];
      return items.findIndex(({ id }) => id === first);
    }
    return direction === 'next'
      ? (currentIndex ?? -1) + 1
      : Math.max(0, (currentIndex ?? 0) - 1);
  }

  function activationFallback(
    eligibleIds: readonly number[],
    chosenId: number,
    direction: number,
    wrap: boolean,
  ): readonly number[] | undefined {
    const method = activeShuffle();
    if (method !== 'random' && method !== 'melofon') return undefined;
    const eligible = new Set(eligibleIds);
    const current = currentEntry()?.id;
    const fallback = direction < 0
      ? roundHistory.slice(0, historyCursor).reverse()
      : method === 'random'
      ? orderedRandomCandidates(
        eligibleIds,
        randomUpcoming,
        current,
      )
      : wrap && repeat === 'all' && currentIndex === items.length - 1
      ? roundPreview(Object.freeze(items)).order
      : eligibleIds.slice(eligibleIds.indexOf(chosenId));
    return [...new Set(fallback)].filter((id) =>
      eligible.has(id) && id !== chosenId &&
      (id !== current || eligible.size === 1)
    );
  }

  function endUnshuffledRound(): boolean {
    if (shuffle || !originalPos.size) return false;
    items = restoreOriginalOrder(items, originalPos);
    originalPos.clear();
    clearHistory();
    version++;
    return true;
  }

  const progressMs = (): number => {
    const entry = currentEntry();
    if (entry === null) return 0;
    if (sinkRequired) return scheduledProgressMs ?? baseProgressMs;
    const length = queueDuration(entry);
    const elapsed = state === 'play'
      ? baseProgressMs + (monotonicNow() - startedAt)
      : baseProgressMs;
    const progress = Math.max(0, Math.round(elapsed));
    return entry.facts.kind === 'web' && entry.facts.mode !== 'finite'
      ? progress
      : Math.min(progress, length ?? 0);
  };

  function positionSample() {
    return {
      itemProgressMs: state === 'stop' ? 0 : progressMs(),
      // With a sink the position is the last observation, not a projection.
      positionAtMs: state !== 'play'
        ? null
        : sinkRequired && clock !== null
        ? clock.reportedAtMs
        : now(),
    };
  }

  // Play from the current index (or the queue head), resetting the clock.
  const startAt = (index: number) => {
    discontinuity();
    currentIndex = index;
    baseProgressMs = 0;
    startedAt = monotonicNow();
    state = 'play';
    stoppedAtBookmark = false;
    anchor(true);
  };

  function startNewAt(index: number, previous: number | undefined) {
    startAt(index);
    rememberSelection(previous, currentEntry()?.id);
    if (activeShuffle() === 'random' && currentEntry()?.id !== previous) {
      resetRandomUpcoming();
    }
  }

  const doPlay = (fromPosition?: number) => {
    if (items.length === 0) return; // empty queue: 204, state stays stop
    if (fromPosition !== undefined) {
      const at = Math.min(
        Math.max(0, Math.trunc(fromPosition)),
        items.length - 1,
      );
      startNewAt(at, currentEntry()?.id);
      return;
    }
    if (state === 'pause') {
      // Resume from the frozen position.
      baseProgressMs = queueCapabilities(currentEntry()).live
        ? 0
        : progressMs();
      discontinuity();
      startedAt = monotonicNow();
      state = 'play';
      stoppedAtBookmark = false;
      anchor();
      return;
    }
    if (state === 'stop') startNewAt(currentIndex ?? 0, currentEntry()?.id);
  };

  const doPause = (intent: 'pause' | 'stop' = 'pause') => {
    if (state === 'stop') return;
    if (intent === 'stop') stoppedAtBookmark = true;
    if (state === 'pause') return;
    baseProgressMs = progressMs();
    discontinuity();
    state = 'pause';
    anchor();
  };

  const doStop = () => {
    discontinuity();
    state = 'stop';
    stoppedAtBookmark = false;
    currentIndex = null;
    baseProgressMs = 0;
    clock = null;
  };

  function orderForAddition(
    base: readonly QueueEntry[],
    index: number | null,
    added: readonly QueueEntry[],
    position?: number | 'mix',
  ): readonly QueueEntry[] {
    const method = activeShuffle();
    const split = (index ?? -1) + 1;
    if (position === 'mix') {
      return [
        ...base.slice(0, split),
        ...mixInto(
          base.slice(split),
          added,
          method ?? 'melofon',
          rng,
          base[split - 1],
        ),
      ];
    }
    if (position === undefined) {
      if (method && method !== 'random' && shuffleSettings.reshuffleOnAdd) {
        return [
          ...base.slice(0, split),
          ...ordered([...base.slice(split), ...added], method),
        ];
      }
      return [
        ...base,
        ...(method === 'melofon' ? spreadOrder(added, rng) : added),
      ];
    }
    if (position >= base.length) return [...base, ...added];
    const at = Math.max(0, Math.trunc(position));
    return [...base.slice(0, at), ...added, ...base.slice(at)];
  }

  /** Where playback was before the start, until somebody uses the player. */
  function withheldPlace() {
    return withheld?.generation === generation
      ? withheld.queue.place
      : undefined;
  }

  function playbackPlace() {
    return state === 'stop'
      ? { entryId: undefined, positionMs: 0 }
      : { entryId: currentEntry()?.id, positionMs: progressMs() };
  }

  function savedQueue(): {
    items: readonly QueueSnapshot['items'][number][];
    originalPos: ReadonlyMap<number, number>;
  } {
    return withheld
      ? withWithheld<QueueSnapshot['items'][number]>(
        { items, originalPos },
        withheld.queue.entries,
        withheld.queue,
      )
      : { items, originalPos };
  }

  /** Forget the withheld entries behind this one: nobody wants them back. */
  function giveUpWithheldAfter(entryId: number): boolean {
    if (!withheld) return false;
    const { queue } = withheld;
    const saved = savedQueue().items.map(({ id }) => id);
    const kept = new Set(saved.slice(0, saved.indexOf(entryId) + 1));
    const entries = queue.entries.filter(({ id }) => kept.has(id));
    if (entries.length === queue.entries.length) return false;
    const { place, ...rest } = queue;
    withheld.queue = {
      ...rest,
      entries,
      ...(place && kept.has(place.entryId) ? { place } : {}),
    };
    withheld.history = undefined;
    return true;
  }

  function returnWithheld(
    found: readonly QueueEntry[],
    complete = true,
  ): boolean {
    if (!withheld) return false;
    const place = withheldPlace();
    const history = withheld.generation === generation
      ? withheld.history
      : undefined;
    const { queue } = withheld;
    const waiting = new Set(queue.entries.map(({ id }) => id));
    const returning = found.filter(({ id }) => waiting.has(id));
    const returned = new Set(returning.map(({ id }) => id));
    const remaining = complete
      ? []
      : queue.entries.filter(({ id }) => !returned.has(id));
    const { place: savedPlace, ...rest } = queue;
    withheld = remaining.length
      ? {
        ...withheld,
        queue: {
          ...rest,
          entries: remaining,
          ...(savedPlace && !returned.has(savedPlace.entryId)
            ? { place: savedPlace }
            : {}),
        },
      }
      : null;
    if (!returning.length && !complete) return false;
    if (!returning.length) return true;
    const currentId = currentEntry()?.id;
    const whole = withWithheld(
      { items, originalPos },
      returning,
      queue,
    );
    items = whole.items;
    if (history) {
      restoreShuffleHistory(
        history,
        new Set(items.map(({ id }) => id)),
      );
    }
    originalPos.clear();
    for (const [id, position] of whole.originalPos) {
      originalPos.set(id, position);
    }
    version++;
    const index = items.findIndex(({ id }) => id === place?.entryId);
    if (place && index !== -1) {
      discontinuity();
      pauseAt(index, place.positionMs);
      // Restoring the saved bookmark is not a user command. Remaining entries
      // still own their saved shuffle history across this internal transition.
      if (withheld && history) withheld.generation = generation;
    } else if (currentId !== undefined) {
      currentIndex = items.findIndex(({ id }) => id === currentId);
    }
    reconcileRandomPool();
    return true;
  }

  function restoreShuffleHistory(
    snapshot: Pick<
      PlayerStateSnapshot,
      'shuffleHistory' | 'shuffleHistoryCursor'
    >,
    ids: ReadonlySet<number>,
  ) {
    roundHistory = [];
    historyCursor = -1;
    const savedHistory = snapshot.shuffleHistory ?? [];
    const savedCursor = snapshot.shuffleHistoryCursor ??
      savedHistory.length - 1;
    for (const [index, id] of savedHistory.entries()) {
      if (!ids.has(id)) continue;
      roundHistory.push(id);
      if (index <= savedCursor) historyCursor++;
    }
  }

  function shuffleSnapshot(): ReturnType<Player['shuffleSnapshot']> {
    const history = withheld?.generation === generation
      ? withheld.history
      : undefined;
    return {
      ...(randomUpcoming.length ? { randomUpcoming: [...randomUpcoming] } : {}),
      ...(history ?? (roundHistory.length
        ? {
          shuffleHistory: [...roundHistory],
          shuffleHistoryCursor: historyCursor,
        }
        : {})),
    };
  }

  /** At a saved place. Only the position is known, not when it started. */
  function pauseAt(index: number, positionMs: number) {
    currentIndex = index;
    // A declared catalog duration is not an upper bound on decoded media.
    // Keep the saved native bookmark even for longer/unknown decodes.
    baseProgressMs = Math.max(0, Math.round(positionMs));
    startedAt = monotonicNow();
    state = 'pause';
    clock = { startedAtMs: null, reportedAtMs: now() };
  }

  function queueClear() {
    items = [];
    withheld = null;
    originalPos.clear();
    clearShuffleRun();
    version++;
    doStop();
  }

  function planQueueAddition(
    media: QueueMedia[],
    { position, firstId = nextId, clear, shuffle: toggle }: Parameters<
      Player['planQueueAddition']
    >[1],
  ): QueueAddition {
    if (!Number.isSafeInteger(firstId) || firstId < nextId) {
      throw new Error('Invalid reserved queue ids');
    }
    const basis = { items, currentIndex, nextId, shuffle, shuffleSettings };
    const base = clear ? [] : items;
    const index = clear ? null : currentIndex;
    const currentId = index === null ? undefined : base[index]?.id;
    const added = media.map((item, offset) => ({
      ...item,
      id: firstId + offset,
    }));
    const inserted = orderForAddition(base, index, added, position);
    const insertedIndex = currentId === undefined
      ? null
      : inserted.findIndex(({ id }) => id === currentId);
    const positions = clear ? new Map<number, number>() : originalPos;
    const finalOrder = toggle === undefined || toggle === shuffle
      ? inserted
      : orderForShuffleChange(
        inserted,
        insertedIndex,
        toggle,
        positionsForToggle(),
      );

    function positionsForToggle() {
      if (toggle || activeShuffle() !== 'melofon') return positions;
      const withAdded = new Map(positions);
      rememberOriginalAdd(added, withAdded);
      return withAdded;
    }

    function commit(prepared: QueueMedia[]): QueueEntry[] | null {
      if (
        nextId !== basis.nextId || shuffle !== basis.shuffle ||
        shuffleSettings !== basis.shuffleSettings || !clear &&
          (!sameOccurrenceOrder(items, basis.items) ||
            currentIndex !== basis.currentIndex)
      ) return null;
      const refreshed = !clear && items !== basis.items
        ? new Map(items.map((entry) => [entry.id, entry]))
        : undefined;
      if (clear) queueClear();
      const publishAdded = prepared === media
        ? added
        : prepared.map((item, offset) => ({ ...item, id: firstId + offset }));
      function publishOrder(list: readonly QueueEntry[]) {
        return prepared === media && !refreshed
          ? list
          : list.map(function publishEntry(entry) {
            return publishAdded[entry.id - firstId] ??
              refreshed?.get(entry.id) ?? entry;
          });
      }
      nextId = firstId + added.length;
      rememberOriginalAdd(publishAdded);
      items = publishOrder(inserted);
      currentIndex = insertedIndex;
      reconcileRandomPool();
      version++;
      if (toggle !== undefined) {
        applyShuffleChange(
          toggle,
          finalOrder === inserted ? items : publishOrder(finalOrder),
        );
      }
      return publishAdded;
    }

    return {
      added,
      items: finalOrder,
      currentIndex: currentId === undefined
        ? null
        : finalOrder.findIndex(({ id }) => id === currentId),
      commit,
    };
  }

  function addSources(
    media: QueueMedia[],
    position?: number | 'mix',
    firstId?: number,
  ): QueueEntry[] {
    return planQueueAddition(media, { position, firstId }).commit(media)!;
  }

  const canAdvanceEnded = () => {
    if (state !== 'play') return false;
    const entry = currentEntry();
    if (!entry || entry.facts.kind === 'web' && entry.facts.mode !== 'finite') {
      return false;
    }
    // A physical sink owns the gate for the entire run, not the reader's life.
    // Missing/cleaned-up readers, EOF and accepted durations cannot open it.
    if (sinkRequired) {
      if (!source || source.outcome !== 'eof' || !source.complete) return false;
    } else if (
      source && (source.outcome !== 'eof' ||
        monotonicNow() < source.legacyDrainAt)
    ) return false;
    const length = queueDuration(entry) ?? 0;
    if (entry.facts.kind !== 'song' && source) {
      return source.outcome === 'eof';
    }
    // Preserve library duration-clock behavior, including unknown lengths.
    return length > 0 && baseProgressMs + monotonicNow() - startedAt >= length;
  };

  const applySuccessor = (
    plan: SuccessorPlan,
    entryId = plan.entryId,
    prepared?: PlaybackSource,
    continuous = false,
  ): AdvanceResult => {
    const reading = prepared ? preparedSources.get(prepared) : undefined;
    if (
      plan.revision !== version || plan.currentEntryId !== currentEntry()?.id ||
      plan.repeat !== repeat || plan.consume !== consume ||
      plan.reason === 'natural' && !canAdvanceEnded() ||
      entryId !== null && !plan.candidates.includes(entryId) ||
      prepared &&
        (!reading || prepared.signal.aborted || prepared.entryId !== entryId) ||
      continuous && (!reading?.claimed || plan.reason !== 'natural')
    ) return 'none';
    // Transfer the exact reserved incarnation through the discontinuity. Other
    // future reads are revoked; the previous playing record still owns its EOF
    // and completion until this synchronous publication.
    if (prepared) preparedSources.delete(prepared);
    const previousId = currentEntry()?.id;
    let queueChanged = false;
    if (plan.roundPreview && entryId !== null) {
      if (shuffle && !originalPos.size) recordOriginalOrder();
      if (!shuffle) originalPos.clear();
      clearHistory();
      items = plan.items;
      version++;
      queueChanged = true;
    }
    if (plan.removedEntryId !== null) {
      items = plan.items;
      version++;
      queueChanged = true;
    }
    if (continuous && reading) {
      const previous = source;
      source = reading;
      currentIndex = items.findIndex((item) => item.id === entryId);
      generation++;
      baseProgressMs = reading.positionMs;
      scheduledProgressMs = reading.positionMs;
      playbackRate = reading.playbackRate;
      startedAt = monotonicNow();
      anchor(true);
      // Publication revokes only the completed primary. Later admitted readers
      // and their accepted native prefixes belong to this same transport epoch.
      previous?.controller.abort();
    } else if (entryId === null) doStop();
    else startAt(items.findIndex((item) => item.id === entryId));
    if (reading) {
      source = reading;
      if (!continuous) {
        baseProgressMs = reading.positionMs;
        scheduledProgressMs = reading.positionMs;
      }
    }
    if (plan.removedEntryId !== null) {
      forgetOccurrences(new Set([plan.removedEntryId]));
    }
    if (entryId === null && activeShuffle() === 'melofon') clearHistory();
    else if (entryId !== null) {
      rememberSelection(
        plan.removedEntryId !== null || plan.roundPreview
          ? undefined
          : previousId,
        entryId,
      );
      if (plan.randomUpcoming) {
        randomUpcoming = picksAfterSuccessor(plan, entryId);
      } else if (plan.removedEntryId !== null || entryId !== previousId) {
        reconcileRandomPool();
      }
    }
    if (entryId === null && endUnshuffledRound()) queueChanged = true;
    return queueChanged ? 'player+queue' : 'player';
  };

  return {
    attachSink() {
      const binding = {};
      sinks.add(binding);
      sinkRequired = true;
      return () => {
        sinks.delete(binding);
      };
    },
    status(): PlayerStatus {
      // Stopped means no current — not the queue head. A queue-head-as-
      // current fallback makes a stale item look played everywhere the
      // status is read (and made the now-playing mirror immortal).
      const entry = state === 'stop' ? null : currentEntry();
      return {
        state,
        ...(stoppedAtBookmark && { stoppedAtBookmark: true as const }),
        repeat,
        consume,
        shuffle,
        volume,
        crossfadeMs,
        current: entry,
        itemLengthMs: entry === null ? 0 : queueDuration(entry) ?? 0,
        ...positionSample(),
        playbackRate: state !== 'play' ? 0 : sinkRequired ? playbackRate : 1,
        clock: clock === null ? null : { ...clock },
        generation,
        capabilities: queueCapabilities(entry),
      };
    },

    openSource(entryId, expectedGeneration) {
      if (
        state !== 'play' || currentEntry()?.id !== entryId ||
        generation !== expectedGeneration || source?.claimed
      ) return null;
      source ??= makeSource(
        entryId,
        queueCapabilities(currentEntry()).seekable
          ? deliveredGeneration === generation ? progressMs() : baseProgressMs
          : 0,
      );
      source.claimed = true;
      return source.token;
    },
    prepareSource(entryId, expectedGeneration, startMs = 0) {
      if (
        state !== 'play' || generation !== expectedGeneration ||
        !items.some((item) => item.id === entryId)
      ) return null;
      const record = makeSource(entryId, startMs);
      preparedSources.set(record.token, record);
      return record.token;
    },
    initialPosition(positionMs) {
      if (
        source?.claimed || !Number.isSafeInteger(positionMs) || positionMs < 0
      ) {
        throw new RangeError('Invalid initial source position');
      }
      baseProgressMs = positionMs;
      scheduledProgressMs = positionMs;
      startedAt = monotonicNow();
      anchor();
    },
    admitSource(token) {
      const record = preparedSources.get(token);
      if (!record || token.signal.aborted || record.claimed) return false;
      record.claimed = true;
      return true;
    },
    hasSource(token) {
      return !token.signal.aborted &&
        (source?.token === token || preparedSources.has(token));
    },
    reanchorSource(expectedGeneration, entryId, positionMs) {
      if (
        generation !== expectedGeneration || currentEntry()?.id !== entryId ||
        state !== 'play' || !Number.isSafeInteger(positionMs) || positionMs < 0
      ) return false;
      discontinuity();
      baseProgressMs = positionMs;
      scheduledProgressMs = positionMs;
      startedAt = monotonicNow();
      anchor();
      return true;
    },
    cancelSource(token) {
      if (source?.token === token) cancelSource();
      const prepared = preparedSources.get(token);
      preparedSources.delete(token);
      prepared?.controller.abort();
    },
    sourceComplete(token) {
      const record = source?.token === token
        ? source
        : preparedSources.get(token);
      if (
        !record?.claimed || record.outcome !== 'eof' ||
        record.complete || token.signal.aborted
      ) return false;
      record.complete = true;
      return true;
    },
    sourceCompatibilityRemaining(token) {
      if (source?.token !== token || !sinkRequired) return 0;
      const entry = currentEntry();
      if (entry?.facts.kind !== 'song') return 0;
      const length = queueDuration(entry) ?? 0;
      return length > 0
        ? Math.max(0, length - baseProgressMs - (monotonicNow() - startedAt))
        : 0;
    },
    sourcePosition(token, positionMs, rate) {
      const record = source?.token === token
        ? source
        : preparedSources.get(token);
      if (
        !record?.claimed || token.signal.aborted || !sinkRequired ||
        !Number.isSafeInteger(positionMs) || positionMs < 0
      ) return false;
      record.positionMs = positionMs;
      record.playbackRate = rate;
      if (source !== record) return true;
      scheduledProgressMs = positionMs;
      playbackRate = rate;
      if (clock) clock = { ...clock, reportedAtMs: now() };
      return true;
    },
    freezePosition(expectedGeneration, positionMs) {
      if (
        generation !== expectedGeneration || state !== 'pause' ||
        !Number.isSafeInteger(positionMs) || positionMs < 0
      ) return false;
      baseProgressMs = positionMs;
      scheduledProgressMs = positionMs;
      playbackRate = 0;
      return true;
    },
    sourceAudio(token, durationMs) {
      const record = source?.token === token
        ? source
        : preparedSources.get(token);
      if (
        !record?.claimed || record.outcome || token.signal.aborted ||
        !Number.isFinite(durationMs) || durationMs <= 0
      ) return false;
      if (source !== record) return true;
      deliveredGeneration = generation;
      if (!sinkRequired) {
        source.legacyDrainAt = Math.max(monotonicNow(), source.legacyDrainAt) +
          durationMs;
      }
      return true;
    },
    sourceOutcome(token, outcome) {
      const record = source?.token === token
        ? source
        : preparedSources.get(token);
      if (
        !record?.claimed || record.outcome || state !== 'play' ||
        token.signal.aborted
      ) return false;
      record.outcome = outcome;
      return true;
    },
    sourceMetadata(token, metadata, scheduled = false) {
      const entry = currentEntry();
      if (
        source?.token !== token || token.signal.aborted ||
        source.outcome && !scheduled || state !== 'play' ||
        entry?.id !== token.entryId || entry.facts.kind !== 'web' ||
        !isWebReference(entry.reference)
      ) return false;
      const facts = { ...entry.facts };
      // Only direct URLs learn their station name from the stream header.
      if (entry.reference.kind === 'url' && metadata.title !== undefined) {
        facts.title = metadata.title;
      }
      if (metadata.streamTitle !== undefined) {
        facts.streamTitle = metadata.streamTitle;
      }
      if (metadata.streamUrl !== undefined) {
        facts.streamUrl = metadata.streamUrl;
      }
      if (
        facts.title === entry.facts.title &&
        facts.streamTitle === entry.facts.streamTitle &&
        facts.streamUrl === entry.facts.streamUrl
      ) return false;
      return replaceOccurrence(entry.id, { reference: entry.reference, facts });
    },
    canAdvanceEnded,

    play(fromPosition?: number) {
      doPlay(fromPosition);
    },

    pause(intent) {
      doPause(intent);
    },

    stop() {
      doStop();
    },

    toggle() {
      if (items.length === 0) return;
      if (state === 'play') doPause();
      else doPlay();
    },

    traversalIndex,
    activationFallback,
    next(fallbackId) {
      if (items.length === 0) return;
      const method = activeShuffle();
      const index = fallbackId === undefined
        ? traversalIndex('next')
        : items.findIndex(({ id }) => id === fallbackId);
      if (index < 0 || index >= items.length) {
        endUnshuffledRound();
        if (method === 'melofon') clearHistory();
        doStop();
        return;
      }
      const selected = items[index].id;
      let previous = currentEntry()?.id;
      if (method === 'random') {
        const pick = randomUpcoming.indexOf(selected);
        randomUpcoming = pick < 0 ? [] : randomUpcoming.slice(pick + 1);
      } else if (
        method === 'melofon' && repeat === 'all' &&
        currentIndex === items.length - 1
      ) {
        if (!originalPos.size) recordOriginalOrder();
        items = roundPreview(Object.freeze(items)).items;
        version++;
        clearHistory();
        previous = undefined;
      }
      startAt(items.findIndex(({ id }) => id === selected));
      rememberSelection(previous, selected);
      reconcileRandomPool();
    },

    previous(fallbackId) {
      if (items.length === 0) return;
      const index = fallbackId === undefined
        ? traversalIndex('previous')
        : items.findIndex(({ id }) => id === fallbackId);
      const method = activeShuffle();
      if (
        method !== undefined && method !== 'preshuffle' && historyCursor > 0
      ) {
        if (fallbackId === undefined) historyCursor--;
        else {
          const from = roundHistory.lastIndexOf(fallbackId, historyCursor - 1);
          if (from >= 0) historyCursor = from;
          else rememberSelection(currentEntry()?.id, fallbackId);
        }
      }
      if (method === 'random') {
        roundHistory = roundHistory.slice(0, historyCursor + 1);
      }
      startAt(index);
      if (method === 'random') resetRandomUpcoming();
    },

    restart() {
      if (currentIndex === null) return;
      const paused = state === 'pause';
      const intent = stoppedAtBookmark ? 'stop' : 'pause';
      startAt(currentIndex);
      if (paused) doPause(intent);
    },

    setShuffle,
    configureShuffle(settings) {
      const restart = shuffle && settings.method !== shuffleSettings.method;
      if (restart) setShuffle(false);
      shuffleSettings = settings;
      if (restart) setShuffle(true);
    },

    setConsume(on) {
      consume = on;
    },

    setRepeat(mode) {
      if (repeat !== mode) roundPreviews = new WeakMap();
      repeat = mode;
    },

    setCrossfade(ms) {
      crossfadeFrames(ms);
      crossfadeMs = ms;
    },

    setVolume(opts) {
      if (opts.volume !== undefined) volume = clampVolume(opts.volume);
      else if (opts.step !== undefined) {
        volume = clampVolume(volume + opts.step);
      } else return;
    },

    seek(opts) {
      const index = currentIndex ?? (items.length > 0 ? 0 : null);
      if (index === null) return false;
      const entry = items[index];
      if (!queueCapabilities(entry).seekable) return true;
      const length = queueDuration(entry) ?? 0;
      const target = opts.positionMs !== undefined
        ? opts.positionMs
        : progressMs() + (opts.seekMs ?? 0);
      const restart = state === 'stop';
      discontinuity();
      currentIndex = index;
      if (restart) rememberSelection(undefined, entry.id);
      if (restart && activeShuffle() === 'random') resetRandomUpcoming();
      baseProgressMs = Math.min(
        Math.max(0, Math.round(target)),
        length > 0 ? length : Infinity,
      );
      startedAt = monotonicNow();
      state = 'play'; // OwnTone starts playback after a seek
      stoppedAtBookmark = false;
      anchor(restart);
      return true;
    },

    queue() {
      return { version, items: [...items] };
    },
    withheldEntries: () => [...withheld?.queue.entries ?? []],
    returnWithheld,
    placeSnapshot() {
      const place = withheldPlace();
      const status = playbackPlace();
      const id = place?.entryId ?? status.entryId;
      const index = savedQueue().items.findIndex((entry) => entry.id === id);
      return {
        state: place ? 'pause' : state,
        currentIndex: index === -1 ? null : index,
        positionMs: place?.positionMs ?? status.positionMs,
      };
    },
    queueSnapshot() {
      const saved = savedQueue();
      return {
        version,
        nextId,
        items: saved.items.map(function snapshotOccurrence({ id, reference }) {
          const position = saved.originalPos.get(id);
          return {
            id,
            reference: { ...reference },
            ...(position === undefined ? {} : { originalPos: position }),
          };
        }),
      };
    },
    shuffleSnapshot,
    replaceOccurrence,
    playOccurrence(entryId) {
      const at = items.findIndex((entry) => entry.id === entryId);
      if (at < 0) return;
      const previous = currentEntry()?.id;
      const entry = items[at];
      if (
        activeShuffle() === 'melofon' && currentIndex !== null &&
        at !== currentIndex
      ) {
        const after = currentIndex + (at > currentIndex ? 1 : 0);
        const reordered = items.filter((item) => item.id !== entryId);
        reordered.splice(after, 0, entry);
        items = reordered;
        version++;
        startNewAt(after, previous);
        return;
      }
      startNewAt(at, previous);
    },
    playEntry(entryId) {
      const at = items.findIndex((entry) => entry.id === entryId);
      if (at < 0) return;
      const previous = currentEntry()?.id;
      startAt(at);
      rememberSelection(previous, entryId);
      dropDrawnPick(entryId);
    },

    queueAdd(songs, position) {
      return addSources(songs.map(catalogMedia), position);
    },
    queueAddSources: addSources,
    planQueueAddition,
    queueClear,

    queueClearUpcoming() {
      if (currentIndex === null) return;
      if (giveUpWithheldAfter(items[currentIndex].id)) version++;
      if (currentIndex === items.length - 1) return;
      const upcoming = items.slice(currentIndex + 1);
      items = items.slice(0, currentIndex + 1);
      version++;
      forgetOccurrences(new Set(upcoming.map(({ id }) => id)));
      reconcileRandomPool();
    },

    queueRemove(entryId) {
      const at = items.findIndex((entry) => entry.id === entryId);
      if (at < 0) return;
      const previous = currentEntry()?.id;
      const paused = state === 'pause';
      const intent = stoppedAtBookmark ? 'stop' : 'pause';
      items = items.filter((entry) => entry.id !== entryId);
      version++;
      if (previous === entryId) {
        if (at >= items.length) doStop();
        else {
          startNewAt(at, previous);
          if (paused) doPause(intent);
        }
      } else if (currentIndex !== null && at < currentIndex) currentIndex--;
      forgetOccurrences(new Set([entryId]));
      reconcileRandomPool();
    },

    queueMove(entryId, destination) {
      const at = items.findIndex((entry) => entry.id === entryId);
      if (at < 0) return;
      const anchor = state === 'stop' ? null : currentIndex;
      if (destination === 'next' && at === anchor) return;
      const position = destination === 'next'
        ? anchor === null ? 0 : anchor + (at > anchor ? 1 : 0)
        : destination;
      const currentId = currentEntry()?.id;
      const entry = items[at];
      const future = items.filter((item) => item.id !== entryId);
      future.splice(
        Math.min(Math.max(0, Math.trunc(position)), future.length),
        0,
        entry,
      );
      if (future.every((item, index) => item === items[index])) return;
      const before = currentIndex;
      const oldItems = items;
      items = future;
      currentIndex = currentId === undefined
        ? null
        : items.findIndex((item) => item.id === currentId);
      if (
        activeShuffle() === 'melofon' && currentIndex !== null &&
        before !== null
      ) {
        if (
          entryId !== currentId &&
          items.findIndex(({ id }) => id === entryId) > currentIndex
        ) {
          forgetHistory(new Set([entryId]));
        } else if (entryId === currentId && currentIndex < before) {
          const nowUpcoming = new Set(
            items.slice(currentIndex + 1).map(({ id }) => id),
          );
          const played = oldItems.slice(0, before).map(({ id }) => id);
          forgetHistory(new Set(played.filter((id) => nowUpcoming.has(id))));
        }
      }
      version++;
    },

    advanceEnded() {
      if (!canAdvanceEnded()) return 'none';
      return applySuccessor(successorPlan('natural'));
    },

    advanceFailed(failed) {
      return applySuccessor(successorPlan('failure', failed));
    },
    successorPlan,
    applySuccessor,

    restore(snapshot) {
      discontinuity();
      items = [...snapshot.queue];
      withheld = snapshot.withheld
        ? { queue: snapshot.withheld, generation }
        : null;
      nextId = Math.max(
        snapshot.nextId ?? nextId,
        ...items.map((entry) => entry.id + 1),
      );
      version = snapshot.version ?? (items.length ? version + 1 : version);
      repeat = snapshot.repeat;
      consume = snapshot.consume;
      shuffle = snapshot.shuffle;
      originalPos.clear();
      clearShuffleRun();
      roundPreviews = new WeakMap();
      const ids = new Set(items.map(({ id }) => id));
      for (const [id, position] of snapshot.originalPos ?? []) {
        if (ids.has(id)) originalPos.set(id, position);
      }
      if (activeShuffle() === 'random') {
        randomUpcoming = snapshot.randomUpcoming?.filter((id) => ids.has(id)) ??
          [];
      }
      restoreShuffleHistory(snapshot, ids);
      if (withheld) {
        withheld.history = {
          shuffleHistory: snapshot.shuffleHistory,
          shuffleHistoryCursor: snapshot.shuffleHistoryCursor,
        };
      }
      const index = snapshot.currentIndex;
      stoppedAtBookmark = false;
      if (snapshot.state === 'stop' || index === null || items.length === 0) {
        // Stopped (or nothing to point at): queue restored, playback not.
        state = 'stop';
        currentIndex = null;
        baseProgressMs = 0;
        clock = null;
        reconcileRandomPool();
        return;
      }
      pauseAt(
        Math.min(Math.max(0, index), items.length - 1),
        snapshot.positionMs,
      );
      state = snapshot.state;
      reconcileRandomPool();
    },
  };
}

const airplayVolumeKey = 'airplay.defaultSpeakerVolume';
const airplayVolumeSchema = {
  type: 'integer',
  minimum: 0,
  maximum: 100,
  default: 25,
  title: 'Default speaker volume',
  description: 'Starting volume for AirPlay speakers with no existing level',
};

export function createOutputs(
  {
    notify,
    persistence,
    state,
    log = scopedLog('outputs'),
    releaseCredentials,
  }: {
    notify?: Notify;
    persistence?: OutputPersistence;
    state?: State;
    log?: Log;
    releaseCredentials?: (id: string) => void;
  } = {},
): Outputs {
  state?.declare(CONNECTION_STRATEGY_DEFAULT_KEY, {
    type: 'string',
    enum: Object.keys(CONNECTION_STRATEGIES),
    default: DEFAULT_CONNECTION_STRATEGY,
    description: 'Connection strategy assigned to new AirPlay outputs',
  });
  state?.declare(airplayVolumeKey, airplayVolumeSchema);
  const emit = (types: string[]) => notify?.emit(types, undefined, 'all');
  // Empty until a boot registers a real output — no dummy row.
  const outputs: Output[] = [];
  const adopted = new Set<string>();
  const discovered = new Set<string>();
  const withdrawn = new Set<string>();
  const forgetting = new Set<string>();
  const ignored = new Set<string>();
  const ignoring = new Map<string, Promise<void>>();
  const adopting = new Map<string, number>();
  const ignoredIds = () => persistence?.ignoredOutputs?.() ?? [...ignored];
  const isIgnored = (id: string) => ignoredIds().includes(id);
  const blocked = (id: string) => isIgnored(id) || ignoring.has(id);
  const revisions = new Map<string, number>();
  const memberships = new Map<string, number>();
  const membershipRevision = (id: string) => memberships.get(id) ?? 0;
  const move = (id: string) => memberships.set(id, membershipRevision(id) + 1);
  const revision = (id: string) => revisions.get(id) ?? 0;
  const bump = (id: string) => {
    revisions.set(id, revision(id) + 1);
    releaseCredentials?.(id);
  };
  const isAdopted = (id: string) =>
    persistence?.savedOutput
      ? persistence.savedOutput(id) !== undefined
      : adopted.has(id);
  const find = (id: string) => outputs.find((o) => o.id === id) ?? null;
  const receiverIdentities = new Map<
    string,
    { type: string; hardware: string }
  >();
  const identity: Outputs['identity'] = (output) => {
    const acquired = receiverIdentities.get(output.id);
    const hardware = output.receiverIdentity ??
      find(output.id)?.receiverIdentity ??
      (acquired?.type === output.type ? acquired.hardware : undefined);
    return hardware === undefined
      ? output.id
      : outputs.find((row) =>
        row.type === output.type &&
        row.receiverIdentity === hardware
      )?.id ?? output.id;
  };
  const owner = outputPlayerId;
  const member = (row: Output, playerId: number | null) => {
    if (owner(row) !== playerId) move(row.id);
    if (playerId !== null && owner(row) !== playerId) row.linked = true;
    row.playerId = playerId;
    row.selected = playerId === 1;
  };
  let last: OutputCommand | null = null;
  const record = (
    kind: OutputCommand['kind'],
    source?: CommandSource,
    selection?: OutputCommand['selection'],
  ) => {
    last = {
      kind,
      source: source ?? { kind: 'internal' },
      ...(selection === undefined ? {} : { selection }),
    };
  };
  let defaultStrategy = DEFAULT_CONNECTION_STRATEGY;
  let defaultVolume = airplayVolumeSchema.default;
  let initialized = state === undefined;
  const changedDefaults = new Set<string>();
  const applyDefault = (key: string, value: SettingValue | undefined) => {
    if (key === CONNECTION_STRATEGY_DEFAULT_KEY) {
      defaultStrategy = requireConnectionStrategy(value);
    } else {
      defaultVolume = Number(value);
    }
  };
  state?.onChange((key, value) => {
    if (key !== CONNECTION_STRATEGY_DEFAULT_KEY && key !== airplayVolumeKey) {
      return;
    }
    applyDefault(key, value);
    changedDefaults.add(key);
  });
  const readDefault = async (state: State, key: string) => {
    try {
      const value = await state.getTyped(key);
      if (!changedDefaults.has(key)) applyDefault(key, value);
    } catch (error) {
      if (!changedDefaults.has(key)) throw error;
    }
  };
  const initialization = state === undefined ? Promise.resolve() : Promise.all([
    readDefault(state, CONNECTION_STRATEGY_DEFAULT_KEY),
    readDefault(state, airplayVolumeKey),
  ]).then(() => {
    initialized = true;
  });
  // The ready() caller owns the rejection; prevent an unobserved startup task.
  void initialization.catch(() => {});
  const commandListeners = new Set<
    (id: string, cmd: { pin?: string; forget?: true; ignore?: true }) => unknown
  >();
  const snapshot = (o: Output): PersistedOutput => ({
    id: o.id,
    host: o.host,
    port: o.port,
    name: o.name,
    type: o.type,
    selected: o.selected,
    ...(o.playerId === undefined
      ? {}
      : { playerId: o.playerId, linked: o.linked ?? true }),
    volume: o.volume,
    model: o.model,
    receiverIdentity: o.receiverIdentity,
    connectionStrategy: o.connectionStrategy,
  });
  const saveRow = (o: Output) => {
    if (isAdopted(o.id)) persistence?.saveOutput(snapshot(o));
  };
  // Observation and selection are independent runtime references. Losing the
  // former cannot erase the latter, nor can either grant durable ownership.
  const releaseWithdrawn = () => {
    let changed = false;
    for (const id of withdrawn) {
      const row = find(id);
      if (row && owner(row) !== null || isAdopted(id) || adopting.has(id)) {
        continue;
      }
      const idx = outputs.findIndex((o) => o.id === id);
      if (idx !== -1) {
        outputs.splice(idx, 1);
        bump(id);
        changed = true;
      }
      withdrawn.delete(id);
    }
    return changed;
  };
  const changeIgnored = (id: string, value: boolean): Promise<void> => {
    const previous = ignoring.get(id) ?? Promise.resolve();
    // Every marker mutation has its own result; a rejected predecessor must not
    // poison subsequent undo/retry. The reservation also fences control writes.
    const write = previous.catch(() => {}).then(async () => {
      if (value) {
        if (isAdopted(id) || adopting.has(id)) {
          throw new SpeakerError(
            'already_adopted',
            'Forget the adopted speaker before ignoring it',
          );
        }
        if (isIgnored(id)) return;
        const row = find(id);
        if (!row) throw new SpeakerError('not_found', 'Speaker not found');
        if (owner(row) !== null) {
          throw new SpeakerError(
            'speaker_in_use',
            'Deselect the speaker before ignoring it',
          );
        }
      } else if (!isIgnored(id)) {
        throw new SpeakerError('not_found', 'Ignored speaker not found');
      }
      if (persistence && !persistence.setOutputIgnored) {
        throw new Error('speaker ignore persistence unavailable');
      }
      await persistence?.setOutputIgnored?.(id, value);
      if (value) {
        ignored.add(id);
        // A catalog lookup begun before ignore cannot later replace the marker
        // through implicit completion of an older add-by-address operation.
        bump(id);
        await Promise.all(
          [...commandListeners].map((fn) => fn(id, { ignore: true })),
        );
      } else ignored.delete(id);
      emit(['outputs']);
    }).finally(() => {
      if (ignoring.get(id) === write) ignoring.delete(id);
    });
    ignoring.set(id, write);
    return write;
  };

  const api: Outputs = {
    identity,
    ready: () => initialization,
    revision,
    membershipRevision,
    lastCommand: () => last,
    list: (options) =>
      outputs.filter((o) => options?.includeIgnored || !isIgnored(o.id)).map((
        o,
      ) => ({ ...o })),
    get: (id, options) => {
      if (!options?.includeIgnored && isIgnored(id)) return null;
      const found = find(id);
      return found === null ? null : { ...found };
    },
    airplayRegistrationVolume(id, savedVolume) {
      const saved = savedVolume ?? persistence?.savedOutput?.(id)?.volume;
      return find(id)?.volume ?? saved ?? defaultVolume;
    },
    ignored: ignoredIds,
    ignore: (id) => changeIgnored(id, true),
    unignore: (id) => changeIgnored(id, false),
    lifetime: (id) => ({
      adopted: isAdopted(id),
      discovered: discovered.has(id),
    }),
    presence: (id) =>
      withdrawn.has(id) ? 'gone' : discovered.has(id) ? 'observed' : 'unknown',
    restore(output, source) {
      // Restoration uses the adopted cache, never caller-supplied live facts.
      return api.register(output, source, 'restore');
    },
    async adopt(id) {
      const acquired = receiverIdentities.get(id);
      const current = find(id);
      if (current || acquired) {
        id = identity(current ?? { id, type: acquired!.type });
      }
      let row = find(id);
      if (row === null || forgetting.has(id)) return null;
      if (ignoring.has(id)) {
        throw new SpeakerError('speaker_busy', 'Speaker ignore is in progress');
      }
      adopting.set(id, (adopting.get(id) ?? 0) + 1);
      try {
        const current = revision(id);
        if (persistence && !persistence.adoptOutput) {
          throw new Error('speaker adoption persistence unavailable');
        }
        // A control change during the write must also be durable on return.
        let saved: PersistedOutput;
        do {
          saved = snapshot(row);
          await persistence?.adoptOutput?.(saved);
          if (revision(id) !== current || forgetting.has(id)) return null;
          row = find(id);
        } while (
          row !== null &&
          JSON.stringify(snapshot(row)) !== JSON.stringify(saved)
        );
        if (row === null) return null;
        if (!persistence?.savedOutput) adopted.add(id);
        ignored.delete(id);
        emit(['outputs']);
        return { ...row };
      } finally {
        const count = adopting.get(id)! - 1;
        if (count) adopting.set(id, count);
        else adopting.delete(id);
        if (releaseWithdrawn()) emit(['outputs']);
      }
    },
    async forget(id, source) {
      const row = find(id);
      if (!row || forgetting.has(id)) throw new Error('speaker not found');
      if (persistence && !persistence.deleteOutput) {
        throw new Error('speaker deletion persistence unavailable');
      }
      forgetting.add(id);
      bump(id);
      // Publish at once. Cleanup retains its own resource authority, while the
      // persistence owner retries the whole durable delete independently.
      member(row, null);
      const cancellations = [...commandListeners].map((fn) => {
        try {
          return Promise.resolve(fn(id, { forget: true })).catch((error) => {
            log.event('output_listener_failed', { error });
          });
        } catch (error) {
          log.event('output_listener_failed', { error });
          return Promise.resolve();
        }
      });
      api.unregister(id, source);
      adopted.delete(id);
      try {
        await Promise.all([...cancellations, persistence?.deleteOutput?.(id)]);
      } finally {
        forgetting.delete(id);
        emit(['outputs']);
      }
    },
    withdraw(id, source) {
      discovered.delete(id);
      if (!find(id)) return;
      withdrawn.add(id);
      if (isAdopted(id) || owner(find(id)!) !== null || adopting.has(id)) {
        emit(['outputs']);
      } else api.unregister(id, source);
    },
    register(output, source, lifetime = 'observation') {
      if (forgetting.has(output.id)) return output.id;
      if (output.connectionStrategy !== undefined) {
        requireConnectionStrategy(output.connectionStrategy);
      }
      if (!initialized) {
        throw new Error(
          'output defaults not initialized; await outputs.ready()',
        );
      }
      if (output.receiverIdentity !== undefined) {
        receiverIdentities.set(output.id, {
          type: output.type,
          hardware: output.receiverIdentity,
        });
      } else if (!find(output.id)) {
        // A new address-only registration must acquire fresh identity. Retired
        // aliases only redirect the operation which learned that identity;
        // they cannot establish who owns a subsequently reused address.
        receiverIdentities.delete(output.id);
      }
      const id = identity(output);
      const resolved = id !== output.id;
      if (id !== output.id) {
        const alias = output.id;
        const known = find(id)!;
        const wasAdopted = isAdopted(alias);
        // Learning an existing hardware ID resolves this registration to its
        // owner. Do not transfer alias preferences, membership or credentials.
        api.unregister(alias, source);
        adopted.delete(alias);
        discovered.delete(alias);
        withdrawn.delete(alias);
        if (wasAdopted) {
          void persistence?.deleteOutput?.(alias).catch((error) =>
            log.event('output_listener_failed', { error })
          );
        }
        output = {
          ...output,
          ...known,
          host: output.host ?? known.host,
          port: output.port ?? known.port,
          model: output.model ?? known.model,
        };
      }
      const idx = outputs.findIndex((o) => o.id === output.id);
      const previousOwner = find(output.id) ? owner(find(output.id)!) : null;
      const saved = persistence?.savedOutput?.(output.id);
      const previousMember = find(output.id)?.playerId;
      const member = output.playerId === undefined
        ? previousMember === undefined ? saved?.playerId : previousMember
        : output.playerId;
      if (member !== undefined) {
        output = {
          ...output,
          playerId: member,
          selected: member === 1,
          linked: output.linked ?? find(output.id)?.linked ?? saved?.linked ??
            true,
        };
      }
      const connectionStrategy = output.connectionStrategy ??
        find(output.id)?.connectionStrategy ??
        (saved === undefined
          ? defaultStrategy
          : saved.connectionStrategy ?? DEFAULT_CONNECTION_STRATEGY);
      requireConnectionStrategy(connectionStrategy);
      if (lifetime === 'observation') {
        discovered.add(output.id);
        withdrawn.delete(output.id);
      }
      if (idx === -1) {
        bump(output.id);
        outputs.push({
          ...output,
          connectionStrategy,
          ...(blocked(output.id) ? { selected: false } : {}),
        });
      } else {
        // Model is identity, not a session knob: a model-less same-id
        // re-registration (resolve timeout, TXT without `am`) keeps the
        // known model — only an explicit different model replaces it. No
        // other transient field is merged forward. The acquired receiver
        // binding is identity too and must not be erased by preference restores.
        const model = output.model ?? outputs[idx].model;
        const receiverIdentity = output.receiverIdentity ??
          outputs[idx].receiverIdentity;
        outputs[idx] = {
          ...output,
          connectionStrategy,
          ...(blocked(output.id) ? { selected: false } : {}),
          ...(model === undefined ? {} : { model }),
          ...(receiverIdentity === undefined ? {} : { receiverIdentity }),
        };
      }
      if (owner(find(output.id)!) !== previousOwner) move(output.id);
      if (lifetime === 'observation' || resolved) saveRow(find(output.id)!);
      record('register', source);
      log.event('command', {
        command: 'output.register',
        facts: { output: output.id },
        source: source ?? { kind: 'internal' },
      });
      emit(['outputs']);
      return output.id;
    },
    unregister(id, source) {
      const idx = outputs.findIndex((o) => o.id === id);
      if (idx === -1) return false;
      outputs.splice(idx, 1);
      bump(id);
      discovered.delete(id);
      withdrawn.delete(id);
      record('unregister', source);
      // The persisted row stays: last-seen state for a re-announcement.
      log.event('command', {
        command: 'output.unregister',
        facts: { output: id },
        source: source ?? { kind: 'internal' },
      });
      emit(['outputs']);
      return true;
    },
    setMembers(playerId, ids, source) {
      if (!Number.isSafeInteger(playerId) || playerId < 1) {
        throw new Error('Invalid player id');
      }
      if (
        ids.some((id) => find(id) === null || blocked(id) || forgetting.has(id))
      ) return false;
      const affected = outputs.filter((o) =>
        owner(o) === playerId || ids.includes(o.id)
      );
      // Explicit off is a lifetime command even for an already-free speaker
      // (for example a PIN receipt still being encrypted). Preserve that
      // cancellation signal without commanding another player's members.
      const selection = outputs.filter((o) =>
        owner(o) === null || owner(o) === playerId || ids.includes(o.id)
      ).map((o) => ({ id: o.id, selected: ids.includes(o.id) }));
      for (const o of affected) member(o, ids.includes(o.id) ? playerId : null);
      for (const o of affected) saveRow(o);
      releaseWithdrawn();
      record(
        'setEnabled',
        source,
        selection,
      );
      log.event('command', {
        command: 'output.setEnabled',
        facts: { outputs: ids },
        source: source ?? { kind: 'internal' },
      });
      emit(['outputs']);
      return true;
    },
    setEnabled(ids, source) {
      return api.setMembers(1, ids, source);
    },
    toggle(id, source) {
      if (blocked(id)) return null;
      const found = find(id);
      if (found === null) return null;
      member(found, owner(found) === 1 ? null : 1);
      saveRow(found);
      releaseWithdrawn();
      record('toggle', source, [{ id, selected: found.selected }]);
      log.event('command', {
        command: 'output.toggle',
        facts: { output: id },
        source: source ?? { kind: 'internal' },
      });
      emit(['outputs']);
      return { ...found };
    },
    update(id, opts, source) {
      if (blocked(id)) return null;
      if (opts.connectionStrategy !== undefined) {
        requireConnectionStrategy(opts.connectionStrategy);
      }
      const found = find(id);
      if (found === null) return null;
      if (opts.selected !== undefined) {
        if (opts.selected) member(found, 1);
        else if (owner(found) === 1) member(found, null);
      }
      if (opts.volume !== undefined) found.volume = clampVolume(opts.volume);
      if (opts.linked !== undefined) found.linked = opts.linked;
      if (opts.connectionStrategy !== undefined) {
        found.connectionStrategy = opts.connectionStrategy;
      }
      record(
        'update',
        source,
        opts.selected === undefined
          ? undefined
          : [{ id, selected: opts.selected }],
      );
      if (
        opts.selected !== undefined || opts.volume !== undefined ||
        opts.linked !== undefined ||
        opts.connectionStrategy !== undefined
      ) {
        saveRow(found);
        log.event('command', {
          command: 'output.update',
          facts: {
            output: id,
            selected: opts.selected,
            volume: opts.volume,
            connectionStrategy: opts.connectionStrategy,
          },
          source: source ?? { kind: 'internal' },
        });
      }
      if (opts.needsAuthKey !== undefined) {
        found.needsAuthKey = opts.needsAuthKey;
      }
      if (opts.requiresAuth !== undefined) {
        found.requiresAuth = opts.requiresAuth;
      }
      if (opts.hasPassword !== undefined) {
        found.hasPassword = opts.hasPassword;
      }
      if (opts.pin !== undefined) {
        // A command, not state: straight to the boot, never stored.
        for (const fn of [...commandListeners]) {
          try {
            fn(id, { pin: opts.pin });
          } catch (err) {
            log.event('output_listener_failed', { error: err });
          }
        }
      }
      releaseWithdrawn();
      const types = opts.volume === undefined
        ? ['outputs']
        : ['outputs', 'volume'];
      const playerId = owner(found);
      notify?.emit(
        types,
        opts.volume !== undefined && playerId !== null
          ? { volume: [String(playerId)] }
          : undefined,
        'all',
      );
      return { ...found };
    },
    onCommand(fn) {
      commandListeners.add(fn);
      return () => {
        commandListeners.delete(fn);
      };
    },
  };
  return api;
}
