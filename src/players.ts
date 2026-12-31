// Household registry and engine lifecycle. The store owns durable identities;
// each engine owns its commands, clock, queue, source and persistence port.
import type { Store } from './store/index.ts';
import type { StoredPlayer } from './store/players.ts';
import type { EnginePersistence, Persistence } from './persistence.ts';
import {
  type CommandSource,
  createPlayer,
  type Outputs,
  planRestore,
} from './player.ts';
import { SpeakerError, SpeakerOwnerConflictError } from './speaker-errors.ts';
import {
  createPlayback,
  type Playback,
  type PlaybackOptionsPatch,
  type QueueCopyOptions,
} from './playback.ts';
import type { PlaybackReports } from './playback-reports.ts';
import type {
  createPlaybackCapacity,
  PlaybackCapacity,
} from './playback-capacity.ts';
import type { SpeakerPairingView } from './speakers.ts';
import { outputPlayerId, playerOutputs } from './player-outputs.ts';
import type { Notify } from './notify.ts';
import { scopedLog } from './logging.ts';
import { createQueueIds } from './queue-ids.ts';
import {
  createReleaseSet,
  releaseOrThrow,
  type ReleaseSet,
} from './releases.ts';
import type { CatalogPublication, ScanService } from './scan.ts';

export class PlayerError extends Error {
  constructor(
    public readonly code:
      | 'not_found'
      | 'invalid_name'
      | 'invalid_crossfade'
      | 'same_player'
      | 'name_conflict'
      | 'last_player'
      | 'default_player'
      | 'closed',
    message: string,
  ) {
    super(message);
    this.name = 'PlayerError';
  }
}

export interface PlayerBoot {
  retry(id: string): Promise<void>;
  changeCredentials(id: string, save: () => Promise<void>): Promise<void>;
  pair(id: string): Promise<SpeakerPairingView>;
  hasPairing?(id: string): boolean;
  cancelPairing?(id: string): Promise<void>;
  submitPin(id: string, pin: string): Promise<SpeakerPairingView>;
  /** Cancel what a request can wait for, without closing speaker sessions. */
  cancel?(): void;
  close(): Promise<void>;
}

export interface PlayerPatch extends Omit<PlaybackOptionsPatch, 'crossfadeMs'> {
  name?: string;
  crossfadeMs?: unknown;
}

export async function createPlayers(deps: {
  store: Store;
  persistence: Persistence;
  outputs: Outputs;
  reports: PlaybackReports;
  notify: Notify;
  playback:
    & Omit<
      Parameters<typeof createPlayback>[0],
      | 'player'
      | 'playerId'
      | 'outputs'
      | 'reports'
      | 'persistence'
      | 'reserveQueueIds'
      | 'targets'
      | 'capacity'
    >
    & {
      resolveQueueReference: NonNullable<
        Parameters<typeof createPlayback>[0]['resolveQueueReference']
      >;
    };
  targets?(
    playerId: number,
  ): NonNullable<Parameters<typeof createPlayback>[0]['targets']>;
  capacity?: Pick<ReturnType<typeof createPlaybackCapacity>, 'forPlayer'>;
  createBoot?(
    playerId: number,
    playback: Playback,
    outputs: Outputs,
    capacity?: PlaybackCapacity,
  ): PlayerBoot;
  clock?: Parameters<typeof createPlayer>[0];
  now?: () => number;
  maxResumeAgeMs: number;
  /** Published whole scans; unknown saved songs wait for complete coverage.
   * Without this subscription the catalog is already complete. */
  onCatalogued?: ScanService['onCatalogued'];
  /** Cancels the restored playback that creation waits for. */
  stopping?: AbortSignal;
}) {
  type Engine = {
    row: StoredPlayer;
    playback: Playback;
    outputs: Outputs;
    persistence: EnginePersistence;
    capacity?: PlaybackCapacity;
    boot?: PlayerBoot;
    clock?: ReturnType<typeof setInterval>;
    disposing: boolean;
    releases: ReleaseSet;
  };
  const engines = new Map<number, Engine>();
  const releases = createReleaseSet();
  const log = scopedLog('players');
  const queueIds = createQueueIds(
    (count) => deps.store.players.reserveQueueIds(count),
    { onFailure: (error) => log.event('persistence_failed', { error }) },
  );
  let closed = false;
  let closeWork: Promise<void> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let releaseCatalog: (() => void) | undefined;
  const requireOpen = () => {
    if (closed) throw new PlayerError('closed', 'Player registry is closed');
  };
  /** Disposal waits for the closes started here, and reports their failures. */
  function cancel() {
    closed = true;
    releaseCatalog?.();
    releaseCatalog = undefined;
    for (const engine of engines.values()) {
      clearInterval(engine.clock);
      void engine.playback.close().catch(() => {});
      engine.boot?.cancel?.();
    }
  }
  const requireEngine = (id: number) => {
    requireOpen();
    const engine = engines.get(id);
    if (!engine || engine.disposing) {
      throw new PlayerError('not_found', 'Player not found');
    }
    return engine;
  };
  const defaultEngine = () => {
    requireOpen();
    return [...engines.values()].find((engine) => engine.row.isDefault)!;
  };
  const mutate = <T>(operation: () => Promise<T>): Promise<T> => {
    requireOpen();
    const work = tail.then(operation);
    tail = work.catch(() => {});
    return work;
  };
  const changed = (id: number) =>
    deps.notify.emit(['players'], { players: [String(id)] }, 'all');
  const nameFor = (name: string, except?: number) => {
    if (typeof name !== 'string' || !name.trim()) {
      throw new PlayerError('invalid_name', 'Player name is required');
    }
    name = name.trim();
    if (
      [...engines.values()].some((engine) =>
        engine.row.id !== except &&
        engine.row.name.toLowerCase() === name.toLowerCase()
      )
    ) {
      throw new PlayerError('name_conflict', 'Player name is already in use');
    }
    return name;
  };
  const pendingNameReleases = new Map<string, Promise<void>>();

  function releasePlayerName(
    previous: string,
    name: string,
    saved: Promise<void>,
  ) {
    const key = previous.toLowerCase();
    if (key === name.toLowerCase()) return;
    pendingNameReleases.set(key, saved);
    void saved.then(function forgetSavedRename() {
      if (pendingNameReleases.get(key) === saved) {
        pendingNameReleases.delete(key);
      }
    });
  }

  function validatePatchCrossfade(
    playback: Playback,
    value: unknown,
  ): number | undefined {
    if (value === undefined) return;
    try {
      return playback.validateCrossfade(value);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new PlayerError('invalid_crossfade', error.message);
      }
      throw error;
    }
  }

  function patch(
    id: number,
    { name, crossfadeMs, ...opts }: PlayerPatch,
    source?: CommandSource,
  ) {
    return mutate(async function patchPlayer() {
      const engine = requireEngine(id);
      const crossfade = validatePatchCrossfade(engine.playback, crossfadeMs);
      const validatedName = name === undefined ? undefined : nameFor(name, id);
      await engine.playback.patchOptions(
        { ...opts, crossfadeMs: crossfade },
        source,
        function publishPatch(change) {
          const previous = engine.row.name;
          const receipt = deps.persistence.publishedCommands.publish(
            function changePlayer() {
              if (validatedName === undefined) return change([]);
              engine.row.name = validatedName;
              engine.persistence.saveName(validatedName);
              change(['players', 'nowPlaying']);
            },
          );
          if (validatedName !== undefined) {
            releasePlayerName(previous, validatedName, receipt.saved);
          }
          return receipt.command;
        },
      );
    });
  }
  const add = async (row: StoredPlayer): Promise<Engine> => {
    const owned = createReleaseSet();
    try {
      const persistence = deps.persistence.forPlayer(row.id);
      owned.add('persistence', () => persistence.close(), 2);
      const outputs = playerOutputs(deps.outputs, row.id);
      const player = createPlayer({
        ...deps.clock,
        volume: row.volume,
        crossfadeMs: row.crossfadeMs,
      });
      const capacity = deps.capacity?.forPlayer(() => ({
        id: row.id,
        name: row.name,
      }));
      const playback = createPlayback({
        ...deps.playback,
        playerId: row.id,
        playerName: () => row.name,
        player,
        outputs,
        reports: deps.reports,
        persistence: {
          ...persistence,
          saveCommand(atMs) {
            row.commandedAtMs = atMs;
            persistence.saveCommand?.(atMs);
          },
          saveVolume(volume) {
            row.volume = volume;
            persistence.saveVolume?.(volume);
          },
          saveCrossfade(ms) {
            row.crossfadeMs = ms;
            persistence.saveCrossfade?.(ms);
          },
        },
        reserveQueueIds: queueIds.take,
        targets: deps.targets?.(row.id),
        capacity,
        notify: deps.notify,
      });
      owned.add('playback', () => playback.close());
      const engine = {
        row,
        playback,
        outputs,
        persistence,
        capacity,
        disposing: false,
        releases: owned,
      };
      engines.set(row.id, engine);
      releases.add(String(row.id), () => dispose(engine));
      return engine;
    } catch (error) {
      await releaseOrThrow(owned, 'Player acquisition rollback failed', {
        error,
      });
      throw error;
    }
  };
  const start = (engine: Engine) => {
    engine.boot = deps.createBoot?.(
      engine.row.id,
      engine.playback,
      engine.outputs,
      engine.capacity,
    );
    if (engine.boot) {
      const boot = engine.boot;
      engine.releases.add('boot', () => boot.close(), 1);
    }
    engine.clock = setInterval(() => {
      void engine.playback.advanceEnded();
    }, 500);
    engine.releases.add('clock', () => clearInterval(engine.clock), -1);
  };
  async function returnWithheld({ complete }: CatalogPublication) {
    if (closed) return;
    let waiting = false;
    for (const engine of engines.values()) {
      if (engine.disposing) continue;
      try {
        waiting = await engine.playback.returnWithheld(complete) || waiting;
      } catch (error) {
        if (!closed && !engine.disposing) {
          waiting = true;
          log.event('restore_failed', { playerId: engine.row.id, error });
        }
      }
    }
    if (!waiting) {
      releaseCatalog?.();
      releaseCatalog = undefined;
    }
  }
  const dispose = async (engine: Engine) => {
    engine.disposing = true;
    await releaseOrThrow(engine.releases, 'Player disposal failed');
  };
  deps.stopping?.addEventListener('abort', cancel, { once: true });
  try {
    deps.stopping?.throwIfAborted();
    for (const row of await deps.store.players.list()) await add(row);
    // Each fixed player restores independently. Eligibility still depends on
    // its own freshness, media and selected/reachable speakers, not a winner.
    for (const engine of engines.values()) {
      deps.stopping?.throwIfAborted();
      const snapshot = await planRestore({
        queue: await engine.persistence.loadQueue(),
        saved: await engine.persistence.loadPlayerState(),
        resolve: deps.playback.resolveQueueReference,
        nowMs: (deps.now ?? Date.now)(),
        maxAgeMs: deps.maxResumeAgeMs,
        scanned: deps.onCatalogued === undefined,
        selectedOutputPresent: engine.outputs.list().some((row) =>
          row.selected
        ),
      });
      if (snapshot) {
        await engine.playback.restore(snapshot);
        log.event('restore_complete', {
          queued: snapshot.queue.length,
          state: engine.playback.playerView().state,
          currentIndex: snapshot.currentIndex,
          positionMs: snapshot.positionMs,
        });
      }
    }
    // Above every number which the restored queues know. Nobody waits for it.
    void queueIds.fill();
    for (const engine of engines.values()) start(engine);
    releaseCatalog = deps.onCatalogued?.(returnWithheld);
    releases.add('catalog', () => {
      releaseCatalog?.();
      releaseCatalog = undefined;
    }, -1);
  } catch (error) {
    await releaseOrThrow(releases, 'Player startup rollback failed', { error });
  } finally {
    deps.stopping?.removeEventListener('abort', cancel);
  }
  // These functions are captured by hats at load time. Resolve the engine at
  // invocation, not when constructing the service bag. Reports never retarget.
  const current = () => defaultEngine().playback;
  const pairingBoot = (id: string) =>
    [...engines.values()]
      .map((engine) => engine.boot).find((boot) => boot?.hasPairing?.(id));
  const members = (id: number) =>
    deps.outputs.list().filter((row) => outputPlayerId(row) === id);
  const changeMembers = (id: number, ids: string[], source?: CommandSource) => {
    const engine = requireEngine(id);
    const positions: Promise<unknown>[] = [];
    // Admission and the transaction's capture are synchronous. Playback takes
    // its own active demand from the outputs notification; this temporary ticket
    // never becomes a second persistent writer of the engine's demand.
    const reservation = engine.playback.playerView().state === 'play' &&
        engine.capacity &&
        ids.some((id) =>
          deps.outputs.get(id)?.type === engine.capacity!.protocol
        )
      ? engine.capacity.reserve()
      : undefined;
    try {
      const receipt = deps.persistence.publishedCommands.publish(() => {
        const previous = new Set(
          deps.outputs.list().filter((row) =>
            outputPlayerId(row) === id || ids.includes(row.id)
          ).map(outputPlayerId).filter((id): id is number => id !== null),
        );
        previous.add(id);
        if (!deps.outputs.setMembers(id, ids, source)) return false;
        for (const owner of previous) {
          const engine = engines.get(owner);
          if (
            engine && !engine.disposing && !members(owner).length &&
            engine.playback.playerView().state === 'play'
          ) {
            engine.playback.pause({
              kind: 'internal',
              via: 'playback-target-loss',
            });
          }
          if (engine && !engine.disposing) {
            engine.playback.checkpoint();
            positions.push(engine.playback.playerSnapshot());
          }
        }
        return true;
      });
      return receipt.command.then(async (value) => {
        await Promise.all(positions);
        return value;
      });
    } finally {
      reservation?.release();
    }
  };
  const defaultOutputs = {
    list: () => playerOutputs(deps.outputs, defaultEngine().row.id).list(),
    get: (id: string) =>
      playerOutputs(deps.outputs, defaultEngine().row.id).get(id),
    setEnabled: (ids: string[], source?: CommandSource) =>
      mutate(() => changeMembers(defaultEngine().row.id, ids, source)),
    toggle: (id: string, source?: CommandSource) =>
      mutate(async () => {
        const owner = defaultEngine().row.id;
        const row = deps.outputs.get(id);
        if (!row) return null;
        const ids = members(owner).map((row) => row.id).filter((member) =>
          member !== id
        );
        if (outputPlayerId(row) !== owner) ids.push(id);
        if (!await changeMembers(owner, ids, source)) return null;
        return playerOutputs(deps.outputs, owner).get(id);
      }),
    update: (
      id: string,
      opts: Parameters<Outputs['update']>[1],
      source?: CommandSource,
    ) =>
      mutate(async () => {
        const owner = defaultEngine().row.id;
        if (!deps.outputs.get(id)) return null;
        if (opts.selected !== undefined) {
          const ids = members(owner).map((row) => row.id).filter((member) =>
            member !== id
          );
          if (opts.selected) ids.push(id);
          if (!await changeMembers(owner, ids, source)) return null;
        }
        const { selected: _selected, ...preferences } = opts;
        if (Object.keys(preferences).length) {
          if (!deps.outputs.update(id, preferences, source)) return null;
        }
        return playerOutputs(deps.outputs, owner).get(id);
      }),
  };
  const playback: Playback = {
    reportPlaying: deps.reports.reportPlaying,
    reportStopped: deps.reports.reportStopped,
    reportPlayback: deps.reports.reportPlayback,
    reportSessionPlayback: deps.reports.reportSessionPlayback,
    nowPlayingView: deps.reports.nowPlayingView,
    expireReports: deps.reports.expireReports,
    startReportExpiry: deps.reports.startReportExpiry,
    play: (...args) => current().play(...args),
    playEntry: (...args) => current().playEntry(...args),
    pause: (...args) => current().pause(...args),
    stop: (...args) => current().stop(...args),
    toggle: (...args) => current().toggle(...args),
    next: (...args) => current().next(...args),
    previous: (...args) => current().previous(...args),
    restart: (...args) => current().restart(...args),
    setShuffle: (...args) => current().setShuffle(...args),
    shuffleMethod: () => current().shuffleMethod(),
    setConsume: (...args) => current().setConsume(...args),
    setRepeat: (...args) => current().setRepeat(...args),
    setCrossfade: (...args) => current().setCrossfade(...args),
    patchOptions: (...args) => current().patchOptions(...args),
    validateCrossfade: (...args) => current().validateCrossfade(...args),
    setVolume: (...args) => current().setVolume(...args),
    seek: (...args) => current().seek(...args),
    queueAdd: (...args) => current().queueAdd(...args),
    queueAddSources: (...args) => current().queueAddSources(...args),
    queueAddReferences: (...args) => current().queueAddReferences(...args),
    queueClear: (...args) => current().queueClear(...args),
    queueClearUpcoming: (...args) => current().queueClearUpcoming(...args),
    queueRemove: (...args) => current().queueRemove(...args),
    queueMove: (...args) => current().queueMove(...args),
    queueCopyView: () => current().queueCopyView(),
    queueCopied: (...args) => current().queueCopied(...args),
    queueImport: (...args) => current().queueImport(...args),
    advanceEnded: () => current().advanceEnded(),
    attachSink: (...args) => current().attachSink(...args),
    sourceProgress: (...args) => current().sourceProgress(...args),
    bindSource: (...args) => current().bindSource(...args),
    sealSource: (...args) => current().sealSource(...args),
    sourceCompatibilityRemaining: (...args) =>
      current().sourceCompatibilityRemaining(...args),
    completeSource: (...args) => current().completeSource(...args),
    openSource: (...args) => current().openSource(...args),
    prepareNextSource: (...args) => current().prepareNextSource(...args),
    admitSource: (...args) => current().admitSource(...args),
    sourceAccepted: (...args) => current().sourceAccepted(...args),
    overlapSource: (...args) => current().overlapSource(...args),
    beginSourceInput: (...args) => current().beginSourceInput(...args),
    reviseSourceCompletion: (...args) =>
      current().reviseSourceCompletion(...args),
    preparationState: (...args) => current().preparationState(...args),
    finishSources: (...args) => current().finishSources(...args),
    stopAfterSource: (...args) => current().stopAfterSource(...args),
    sourcePlanView: () => current().sourcePlanView(),
    cancelSource: (...args) => current().cancelSource(...args),
    sourceAudio: (...args) => current().sourceAudio(...args),
    retrySource: (...args) => current().retrySource(...args),
    reportSourceOutcome: (...args) => current().reportSourceOutcome(...args),
    reportSourceMetadata: (...args) => current().reportSourceMetadata(...args),
    restore: (...args) => current().restore(...args),
    returnWithheld: (complete) => current().returnWithheld(complete),
    playerView: () => current().playerView(),
    playerSnapshot: () => current().playerSnapshot(),
    queueView: () => current().queueView(),
    queuePageView: (options) => current().queuePageView(options),
    serverNowPlayingView: () => current().serverNowPlayingView(),
    lastCommand: () => current().lastCommand(),
    checkpoint: () => current().checkpoint(),
    close: () => current().close(),
  };
  const registry = {
    playback,
    defaultOutputs,
    freeSpeakers: () =>
      deps.outputs.list().filter((row) => outputPlayerId(row) === null),
    members: (id: number) => {
      requireEngine(id);
      return members(id);
    },
    setLinked: (
      id: number,
      speakerId: string,
      linked: boolean,
      source?: CommandSource,
    ) =>
      mutate(async () => {
        requireEngine(id);
        const speaker = deps.outputs.get(speakerId);
        if (!speaker || outputPlayerId(speaker) !== id) {
          throw new SpeakerError('not_found', 'Player speaker not found');
        }
        await deps.persistence.publishedCommands.publish(() => {
          deps.outputs.update(speakerId, { linked }, source);
        }).command;
      }),
    setSpeakers: (id: number, ids: string[], source?: CommandSource) =>
      mutate(() => changeMembers(id, ids, source)),
    join: (
      id: number,
      speakerId: string,
      source?: CommandSource,
      expectedOwner?: number | null,
    ) =>
      mutate(async () => {
        requireEngine(id);
        const speaker = deps.outputs.get(speakerId);
        if (!speaker) {
          throw new SpeakerError('not_found', 'Speaker not found');
        }
        // The registry lane owns membership. No await separates this check
        // from changeMembers' synchronous publication of the new owner.
        const owner = outputPlayerId(speaker);
        if (expectedOwner !== undefined && owner !== expectedOwner) {
          throw new SpeakerOwnerConflictError(owner);
        }
        if (
          !await changeMembers(id, [
            ...new Set([...members(id).map((row) => row.id), speakerId]),
          ], source)
        ) {
          throw new SpeakerError(
            'speaker_busy',
            'Speaker membership is unavailable',
          );
        }
      }),
    leave: (id: number, speakerId: string, source?: CommandSource) =>
      mutate(async () => {
        requireEngine(id);
        if (!deps.outputs.get(speakerId)) {
          throw new SpeakerError('not_found', 'Speaker not found');
        }
        if (
          !await changeMembers(
            id,
            members(id).map((row) => row.id).filter((member) =>
              member !== speakerId
            ),
            source,
          )
        ) {
          throw new SpeakerError(
            'speaker_busy',
            'Speaker membership is unavailable',
          );
        }
      }),
    list: () =>
      [...engines.values()].filter((e) => !e.disposing).map((e) => ({
        ...e.row,
      })),
    get: (id: number) => requireEngine(id).playback,
    copyQueue: (
      id: number,
      targetId: number,
      opts: QueueCopyOptions,
      source?: CommandSource,
    ) =>
      mutate(async () => {
        const from = requireEngine(id).playback;
        const to = requireEngine(targetId).playback;
        if (id === targetId) {
          throw new PlayerError('same_player', 'Choose another player');
        }
        await to.queueImport(from.queueCopyView(), opts, source, (change) =>
          deps.persistence.publishedCommands.publish(() => {
            change();
            from.queueCopied(targetId, source);
          }).command);
      }),
    defaultId: () => defaultEngine().row.id,
    serverRows: () =>
      [...engines.values()].filter((e) => !e.disposing).flatMap((engine) => {
        const row = engine.playback.serverNowPlayingView();
        return row ? [row] : [];
      }),
    bootForSpeaker(id: string): PlayerBoot {
      const row = deps.outputs.get(id);
      const owner = row ? outputPlayerId(row) : null;
      const engine = owner === null ? defaultEngine() : requireEngine(owner);
      if (!engine.boot) throw new Error('Speaker boot unavailable');
      return engine.boot;
    },
    pairingBoot,
    create: (name: string) =>
      mutate(async () => {
        name = nameFor(name);
        // Create is durability-first and writes directly to the store. A
        // retained rename must free this name in storage before inserting it.
        if (pendingNameReleases.has(name.toLowerCase())) {
          await deps.persistence.drain();
        }
        const row = await deps.store.players.create(name);
        const engine = await add(row);
        start(engine);
        changed(row.id);
        return { ...row };
      }),
    rename: (id: number, name: string) => patch(id, { name }),
    patch,
    setDefault: (id: number) =>
      mutate(async () => {
        requireEngine(id);
        await deps.store.players.setDefault(id);
        for (const engine of engines.values()) {
          engine.row.isDefault = engine.row.id === id;
        }
        changed(id);
        deps.notify.emit(
          ['player', 'queue', 'volume', 'options'],
          Object.fromEntries(
            ['player', 'queue', 'volume', 'options'].map((
              key,
            ) => [key, [String(id)]]),
          ),
          'all',
        );
      }),
    delete: (id: number) =>
      mutate(async () => {
        const engine = requireEngine(id);
        if (engines.size === 1) {
          throw new PlayerError('last_player', 'Cannot delete the last player');
        }
        if (engine.row.isDefault) {
          throw new PlayerError(
            'default_player',
            'Cannot delete the default player',
          );
        }
        await deps.persistence.deletePlayer(id);
        engine.persistence.retire();
        try {
          await releaseOrThrow(releases, 'Player disposal failed', undefined, [
            String(id),
          ]);
        } catch (error) {
          // Deletion is already published durably. Do not invite a duplicate
          // command because cleanup or another player's save failed (decision 31).
          log.event('persistence_failed', { error });
        } finally {
          engines.delete(id);
          // Always mirror the committed delete in runtime ownership, even if
          // disposal failed. The household owner retains any unsaved batch.
          await deps.persistence.publishedCommands.publish(() =>
            deps.outputs.setMembers(id, [], {
              kind: 'internal',
              via: 'player-delete',
            })
          ).command;
          changed(id);
          deps.notify.emit(['outputs', 'nowPlaying'], undefined, 'all');
        }
        await deps.persistence.drain().catch((error) =>
          log.event('persistence_failed', { error })
        );
      }),
    cancel,
    close(): Promise<void> {
      if (closeWork) return closeWork;
      // Accepted registry operations can wait for an engine's work.
      cancel();
      closeWork = (async () => {
        await tail;
        await releaseOrThrow(releases, 'Player registry close failed');
        engines.clear();
      })();
      return closeWork;
    },
  };
  return registry;
}

export type Players = Awaited<ReturnType<typeof createPlayers>>;
