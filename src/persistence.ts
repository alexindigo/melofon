// src/persistence.ts — the store adapter for the player and outputs
// persistence ports. The engine is synchronous, so saves are fire-and-forget,
// serialized on one tail. Player saves which wait there are folded into one, up
// to the next save of another kind: a newer queue makes the older ones needless.
// One with a new name stays by itself.
// Loads are awaited once at boot. drain() lets tests await the tail before
// closing and reopening the store.
import type { Store } from './store/index.ts';
import { type Log, scopedLog } from './logging.ts';
import {
  DEFAULT_CONNECTION_STRATEGY,
  requireConnectionStrategy,
} from './connection-strategy.ts';
import type {
  OutputPersistence,
  PersistedOutput,
  PlayerPersistence,
} from './player.ts';
import type { PersistedPlayerState } from './store/playback.ts';
import type { SpeakerCredentials } from './speaker-credentials.ts';
import type { QueueSnapshot } from './queue-source.ts';
import type { PlayerSave } from './store/players.ts';
import {
  changesName,
  foldPlayerSaves,
  settlePlayerSaves,
  type WaitingPlayerSave,
} from './player-saves.ts';
import type { AdoptedSpeakerSnapshot } from './store/speakers.ts';
import type { State } from './state.ts';
import type { PublishedCommandPort } from './save-receipt.ts';
import { outputPlayerId } from './player-outputs.ts';

type CapturedPlayerSave = PlayerSave & { position?: Promise<number> };
type CachedOutput = { row: PersistedOutput; ordinal: number };

/** Compare saved meaning, not optional/default spelling or live protocol facts. */
function outputPreferences(row: PersistedOutput): unknown[] {
  return [
    row.id,
    row.host,
    row.port,
    row.name,
    row.type,
    outputPlayerId(row),
    row.linked ?? true,
    row.volume,
    row.model,
    row.receiverIdentity,
    row.connectionStrategy ?? DEFAULT_CONNECTION_STRATEGY,
  ];
}

function sameOutputPreferences(
  a: PersistedOutput,
  b: PersistedOutput,
): boolean {
  const left = outputPreferences(a);
  return outputPreferences(b).every((value, index) => value === left[index]);
}

// Capture all ordinary facts synchronously. Only the identified native cutoff
// remains pending; retries reuse its resolved value, never re-read live state.
const capturePlayerSnapshot = (
  row: CapturedPlayerSave,
  failed: (error: unknown) => void,
): WaitingPlayerSave => {
  const { position, ...live } = row;
  const { state, ...facts } = structuredClone(live);
  if (!state) return facts;
  const captured = position
    ? position.then((positionMs) => ({ ...state, positionMs }), (error) => {
      // Capture cannot be retried by storage. Keep this publication's observed
      // position; storage errors still retry the captured facts in order.
      failed(error);
      return state;
    })
    : Promise.resolve(state);
  // The ordered writer may still be behind an older batch when this settles.
  // Retain rejection for that writer without an unhandled intermediate promise.
  void captured.catch(() => {});
  return { ...facts, state: captured };
};

/** Published batches which are saved in one transaction. */
interface SaveGroup {
  batches: { target: string; saved(): void }[];
  save(): Promise<void>;
  /** Only of groups which others of their kind may join. */
  players?: WaitingPlayerSave[];
  failed: boolean;
}

export type { PersistedPlayerState } from './store/playback.ts';

export interface EnginePersistence extends PlayerPersistence {
  publishedCommands: PublishedCommandPort;
  saveName(name: string): void;
  /** Ordered occurrences, durable allocator and revision, without runtime facts. */
  loadQueue(): Promise<QueueSnapshot>;
  /** The player's state row, or null when never persisted. */
  loadPlayerState(): Promise<PersistedPlayerState | null>;
  drain(): Promise<void>;
  close(): Promise<void>;
  /** Successful deletion makes any queued snapshots obsolete, unlike shutdown. */
  retire(): void;
}

export interface Persistence extends PlayerPersistence, OutputPersistence {
  publishedCommands: PublishedCommandPort;
  loadQueue(): Promise<QueueSnapshot>;
  loadPlayerState(): Promise<PersistedPlayerState | null>;
  /** Engine ports share the household write tail, never the output cache. */
  forPlayer(playerId: number): EnginePersistence;
  /** Order durability-first deletion with every ordinary and captured save. */
  deletePlayer(playerId: number): Promise<void>;
  /** Compatibility facade for existing captured-publication callers. */
  changeMemberships<T>(change: () => T): Promise<T>;
  /** Compatibility facade; new consumers use publishedCommands. */
  changePlayers<T>(change: () => T): Promise<T>;
  /** Adopted output preferences only (also seeds the savedOutput cache). */
  loadOutputs(): Promise<PersistedOutput[]>;
  /** The last-known adopted row per output id, kept current by saveOutput.
   * Observations and temporary controls never enter this cache. */
  savedOutput(id: string): PersistedOutput | undefined;
  /** Await every queued write (tests: before closing/reopening the db). */
  drain(): Promise<void>;
  /** Unsaved published batches, without exposing private failure details. */
  health(): { pendingWrites: number };
  /** A retained published batch has failed, including while its retry runs. */
  hasFailedWrites(): boolean;
  /** Reject publications and stop automatic retries, then drain accepted writes
   * with bounded shutdown retries. Exhaustion logs the batches lost on exit;
   * they remain retained for an explicit later close or drain. */
  close(): Promise<void>;
}

export function createPersistence(
  store: Store,
  log: Log = scopedLog('persistence'),
  credentials?: Pick<SpeakerCredentials, 'adopt'>,
  state?: Pick<State, 'declare' | 'getTyped' | 'onChange'>,
  timer = {
    set(callback: () => void, delay: number): { cancel(): void } {
      const handle = setTimeout(callback, delay);
      Deno.unrefTimer(handle);
      return { cancel: () => clearTimeout(handle) };
    },
  },
): Persistence {
  const capturePlayer = (row: CapturedPlayerSave) =>
    capturePlayerSnapshot(
      row,
      (error) => log.event('persistence_failed', { error }),
    );
  let tail: Promise<void> = Promise.resolve();
  let closed = false;
  let closeWork: Promise<void> | undefined;
  const requireOpen = () => {
    if (closed) throw new Error('Persistence is closed');
  };
  let retryTimer: { cancel(): void } | undefined;
  let retryEpoch = 0;
  let retryAttempt = 0;
  const retryKey = 'persistence.retryBackoffMs';
  const retryDefault = [1000, 2000, 5000, 30000];
  let backoff = retryDefault;
  const shutdownRetryKey = 'persistence.shutdownRetries';
  let shutdownRetries = 2;
  state?.declare(retryKey, {
    type: 'array',
    items: { type: 'integer', minimum: 1, maximum: 600000 },
    default: retryDefault,
    description:
      'Published save retry delays in ms; repeat the last delay until saved; empty uses defaults',
  });
  state?.declare(shutdownRetryKey, {
    type: 'integer',
    minimum: 0,
    default: shutdownRetries,
    description:
      'Extra attempts to save retained batches before shutdown; uses the retry backoff without repeating indefinitely',
  });
  let policyRevision = 0;
  const loadPolicy = async () => {
    const revision = ++policyRevision;
    try {
      const [delays, retries] = await Promise.all([
        state?.getTyped(retryKey),
        state?.getTyped(shutdownRetryKey),
      ]);
      if (revision === policyRevision) {
        if (Array.isArray(delays)) {
          backoff = delays.length ? delays as number[] : retryDefault;
        }
        if (typeof retries === 'number') shutdownRetries = retries;
      }
    } catch (error) {
      log.event('persistence_failed', { error });
    }
  };
  const unsubscribe = state?.onChange((key) => {
    if (key === retryKey || key === shutdownRetryKey) policyWork = loadPolicy();
  });
  let policyWork = state ? loadPolicy() : Promise.resolve();
  // Includes published batches still waiting to enter the retry queue on tail.
  let acceptedWrites = 0;
  const pendingWrites: SaveGroup[] = [];
  /** Waits for its turn on the tail, and nothing of another kind was accepted
   * since. The next player save joins it. */
  let joinable: SaveGroup | undefined;
  const cancelRetry = () => {
    retryEpoch++;
    retryTimer?.cancel();
    retryTimer = undefined;
  };
  const scheduleRetry = () => {
    if (closed || retryTimer !== undefined || !pendingWrites.length) return;
    const delay = backoff[Math.min(retryAttempt++, backoff.length - 1)];
    const epoch = ++retryEpoch;
    retryTimer = timer.set(() => {
      if (epoch !== retryEpoch || closed) return;
      retryTimer = undefined;
      void drain().catch(() => {});
    }, delay);
  };
  const joinSaves = (group: SaveGroup, later: SaveGroup) => {
    group.batches.push(...later.batches);
    group.players = foldPlayerSaves(group.players!, later.players!);
    group.save = () => savePlayers(group.players!);
  };
  const retryWrites = async () => {
    cancelRetry();
    while (pendingWrites.length) {
      const group = pendingWrites[0];
      // One which failed takes along what came since.
      while (group.players && pendingWrites[1]?.players) {
        joinSaves(group, pendingWrites.splice(1, 1)[0]);
      }
      try {
        await group.save();
      } catch (error) {
        group.failed = true;
        throw error;
      }
      pendingWrites.shift();
      retryAttempt = 0;
      for (const batch of group.batches) {
        acceptedWrites--;
        batch.saved();
      }
    }
  };
  const observe = (write: Promise<void>) => {
    tail = write.catch((error) => log.event('persistence_failed', { error }))
      .finally(scheduleRetry);
  };
  const drain = () => {
    const write = tail.then(retryWrites);
    observe(write);
    return write;
  };
  const admit = () => {
    requireOpen();
    acceptedWrites++;
    return Promise.withResolvers<void>();
  };
  /** On the tail like a save, but of another kind: no player save crosses it. */
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    joinable = undefined;
    return tail.then(work);
  };
  const enqueue = (
    write: () => Promise<void>,
    target: string,
    players?: WaitingPlayerSave[],
    receipt = admit(),
  ) => {
    if (players && changesName(players)) players = undefined;
    const group: SaveGroup = {
      batches: [{ target, saved: receipt.resolve }],
      save: write,
      players,
      failed: false,
    };
    if (players && joinable) joinSaves(joinable, group);
    else {
      const work = inTurn(async () => {
        if (joinable === group) joinable = undefined;
        // Published intent succeeds independently of storage. Retain every whole
        // batch behind its predecessors; this owner wakes itself when idle.
        pendingWrites.push(group);
        await retryWrites();
      });
      if (players) joinable = group;
      observe(work);
    }
    return { attempted: tail, saved: receipt.promise };
  };
  const outputCache = new Map<string, PersistedOutput>();
  let outputWriteOrdinal = 0;
  const outputOrdinals = new Map<string, number>();
  const publishOutput = (row: PersistedOutput, ordinal: number) => {
    if ((outputOrdinals.get(row.id) ?? 0) > ordinal) return;
    outputOrdinals.set(row.id, ordinal);
    outputCache.set(row.id, row);
  };
  // Successful deletion obsoletes player snapshots and membership references,
  // not the rest of a published batch or group.
  const deletedPlayers = new Set<number>();
  /** Of a group. Whoever was deleted meanwhile has nothing left to save. */
  const savePlayers = async (
    rows: readonly WaitingPlayerSave[],
  ): Promise<void> => {
    const left = rows.filter((row) => !deletedPlayers.has(row.playerId));
    if (!left.length) return;
    try {
      await store.players.saveChanges({
        players: await settlePlayerSaves(left),
      });
    } catch (error) {
      if (left.some((row) => deletedPlayers.has(row.playerId))) {
        return await savePlayers(left);
      }
      throw error;
    }
  };
  const survivingOutput = <
    T extends Pick<PersistedOutput, 'playerId' | 'selected' | 'linked'>,
  >(row: T): T => {
    const playerId = outputPlayerId(row);
    return playerId !== null && deletedPlayers.has(playerId)
      ? { ...row, selected: false, playerId: null, linked: true }
      : row;
  };
  const saveChanges = (changes: {
    players: PlayerSave[];
    outputs: AdoptedSpeakerSnapshot[];
  }) =>
    store.players.saveChanges({
      players: changes.players.filter((row) =>
        !deletedPlayers.has(row.playerId)
      ),
      outputs: changes.outputs.map(survivingOutput),
    });
  const outputRevisions = new Map<string, number>();
  // Adoptions under way per speaker. The cache cannot show their preferences
  // yet, so until the last one ends it does not hold the last accepted wish.
  const pendingAdoptions = new Map<string, number>();
  const beginAdoption = (id: string) => {
    pendingAdoptions.set(id, (pendingAdoptions.get(id) ?? 0) + 1);
  };
  const endAdoption = (id: string) => {
    const count = pendingAdoptions.get(id)! - 1;
    if (count) pendingAdoptions.set(id, count);
    else pendingAdoptions.delete(id);
  };
  const ignored = new Set<string>();
  let publication: {
    players: Map<number, CapturedPlayerSave>;
    outputs: Map<string, AdoptedSpeakerSnapshot>;
    previousOutputs: Map<string, CachedOutput>;
  } | undefined;
  const rememberOutput = (
    { previousOutputs }: NonNullable<typeof publication>,
    id: string,
  ) => {
    if (previousOutputs.has(id)) return;
    previousOutputs.set(id, {
      row: outputCache.get(id)!,
      ordinal: outputOrdinals.get(id) ?? 0,
    });
  };
  // Nothing of a dropped publication is saved, so its cache entries would make
  // a later save look unchanged. The ordinal goes back too, or an adoption
  // still under way would count as older than the dropped entry.
  const restoreOutputs = (
    { outputs, previousOutputs }: NonNullable<typeof publication>,
  ) => {
    for (const [id, previous] of previousOutputs) {
      if (outputCache.get(id) !== outputs.get(id)) continue;
      outputCache.set(id, previous.row);
      outputOrdinals.set(id, previous.ordinal);
    }
  };
  const playerTarget = (row: PlayerSave) =>
    `${row.playerId}(${
      Object.keys(row).filter((key) => key !== 'playerId').sort().join(',')
    })`;
  const savePlayer = (row: CapturedPlayerSave) => {
    if (publication) {
      publication.players.set(row.playerId, {
        ...publication.players.get(row.playerId),
        ...row,
      });
    } else {
      requireOpen();
      const players = [capturePlayer(row)];
      enqueue(
        () => savePlayers(players),
        `player:${playerTarget(row)}`,
        players,
      );
    }
  };
  const forPlayer = (playerId: number): EnginePersistence => {
    let active = true;
    const save = (
      write: () => Promise<void>,
      target: string,
      players: WaitingPlayerSave[],
    ) =>
      enqueue(
        async () => {
          if (deletedPlayers.has(playerId)) return;
          try {
            await write();
          } catch (error) {
            // A write queued behind the successful durable delete may already be
            // inside the store lane. It no longer has a player to persist or retry.
            if (!deletedPlayers.has(playerId)) throw error;
          }
        },
        target,
        players,
      );
    return {
      saveQueue(snapshot, state, position) {
        if (!active) return;
        const copy = structuredClone(snapshot);
        if (publication) savePlayer({ playerId, queue: copy, state, position });
        else {
          const captured = capturePlayer({
            playerId,
            queue: copy,
            state,
            position,
          });
          save(
            async () =>
              store.playback.saveQueue(playerId, copy, (await captured.state)!),
            `player:${playerId}:queue`,
            [captured],
          );
        }
      },
      saveState(snapshot, position) {
        if (!active) return;
        if (publication) {
          savePlayer({ playerId, state: structuredClone(snapshot), position });
        } else {
          const captured = capturePlayer({
            playerId,
            state: snapshot,
            position,
          });
          save(
            async () =>
              store.playback.saveState(playerId, (await captured.state)!),
            `player:${playerId}:state`,
            [captured],
          );
        }
      },
      saveCommand(commandedAtMs) {
        if (active) {
          savePlayer({ playerId, commandedAtMs });
        }
      },
      saveVolume(volume) {
        if (active) savePlayer({ playerId, volume });
      },
      saveCrossfade(crossfadeMs) {
        if (active) savePlayer({ playerId, crossfadeMs });
      },
      saveName(name) {
        if (active) savePlayer({ playerId, name });
      },
      publishedCommands,
      changeVolume: async (change) =>
        await publishedCommands.publish(change).command,
      loadQueue: () => store.playback.loadQueue(playerId),
      loadPlayerState: () => store.playback.loadPlayerState(playerId),
      drain,
      async close() {
        active = false;
        await drain();
      },
      retire() {
        active = false;
        deletedPlayers.add(playerId);
      },
    };
  };
  const publishedCommands: PublishedCommandPort = {
    publish<T>(change: () => T) {
      requireOpen();
      if (publication) throw new Error('Nested membership change');
      // Reserve before calling user code, including reentrant health/close.
      // Closing intake cannot turn an already-admitted publication into failure.
      const receipt = admit();
      const batch = {
        players: new Map<number, CapturedPlayerSave>(),
        outputs: new Map<string, AdoptedSpeakerSnapshot>(),
        previousOutputs: new Map<string, CachedOutput>(),
      };
      publication = batch;
      let value: T;
      try {
        value = change();
      } catch (error) {
        acceptedWrites--;
        restoreOutputs(batch);
        throw error;
      } finally {
        publication = undefined;
      }
      // Capture without an await. Retried values cannot follow later mutation
      // of a caller's state object, nor replay any runtime command.
      const players = [...batch.players.values()].map(capturePlayer);
      const outputs = structuredClone([...batch.outputs.values()]);
      const save = enqueue(
        async () =>
          saveChanges({ players: await settlePlayerSaves(players), outputs }),
        `players:${
          [...batch.players.values()].map(playerTarget).join(',')
        } speakers:${outputs.map((row) => row.id).join(',')}`,
        // One which changes speakers, too, stays by itself.
        outputs.length ? undefined : players,
        receipt,
      );
      return { command: Promise.resolve(value), saved: save.saved };
    },
  };
  const home = forPlayer(1);
  const changePlayers = async <T>(change: () => T): Promise<T> =>
    await publishedCommands.publish(change).command;
  function hasFailedWrites(): boolean {
    return pendingWrites.some((write) => write.failed);
  }
  return {
    forPlayer,
    async deletePlayer(playerId) {
      requireOpen();
      const write = inTurn(async () => {
        await retryWrites();
        deletedPlayers.add(playerId);
        try {
          await store.players.delete(playerId);
        } catch (error) {
          deletedPlayers.delete(playerId);
          throw error;
        }
      });
      observe(write);
      await write;
    },
    publishedCommands,
    changeMemberships: changePlayers,
    changePlayers,
    saveQueue: home.saveQueue,
    saveState: home.saveState,
    saveVolume: home.saveVolume,
    saveCrossfade: home.saveCrossfade,
    changeVolume: home.changeVolume,
    loadQueue: home.loadQueue,
    loadPlayerState: home.loadPlayerState,

    saveOutput(row) {
      // A synchronous capture already owns admission, even if an observer
      // closes intake midway through its publication.
      if (!publication) requireOpen();
      // Only explicit adoption (or an adopted row loaded at boot) authorizes
      // preferences to reach disk. A temporary selection cannot mint a row.
      if (!outputCache.has(row.id)) return;
      const connectionStrategy = requireConnectionStrategy(
        row.connectionStrategy ?? DEFAULT_CONNECTION_STRATEGY,
      );
      const saved = { ...row, connectionStrategy };
      if (
        !pendingAdoptions.has(row.id) &&
        sameOutputPreferences(outputCache.get(row.id)!, saved)
      ) return;
      if (publication) rememberOutput(publication, row.id);
      publishOutput(saved, ++outputWriteOrdinal);
      if (publication) {
        publication.outputs.set(row.id, saved);
      } else {
        enqueue(
          () => store.playback.saveOutput(survivingOutput({ ...saved })),
          `speaker:${row.id}:preferences`,
        );
      }
    },

    async adoptOutput(row) {
      requireOpen();
      const revision = outputRevisions.get(row.id);
      // Admission order wins even when this durable-first cache publication
      // finishes after an ordinary snapshot has already been accepted.
      const ordinal = ++outputWriteOrdinal;
      const connectionStrategy = requireConnectionStrategy(
        row.connectionStrategy ?? DEFAULT_CONNECTION_STRATEGY,
      );
      const saved = { ...row, connectionStrategy };
      const save = async (
        records: Parameters<Store['speakers']['saveAdopted']>[1],
      ) => {
        const current = survivingOutput(saved);
        await store.speakers.saveAdopted(current, records);
        if (outputRevisions.get(row.id) === revision) {
          publishOutput(current, ordinal);
          ignored.delete(row.id);
        }
      };
      beginAdoption(row.id);
      try {
        // Reserve the credential incarnation now, before an older queued write
        // can yield to unregister/re-registration of the same speaker id.
        const before = inTurn(retryWrites);
        const write = credentials
          ? credentials.adopt(row.id, save, before)
          : before.then(() => save([]));
        // Keep the serialization tail usable, but return the original rejection
        // to the explicit configuration caller. Publish only a durable cache.
        observe(write);
        await write;
      } finally {
        endAdoption(row.id);
      }
    },

    async deleteOutput(id) {
      requireOpen();
      outputRevisions.set(id, (outputRevisions.get(id) ?? 0) + 1);
      outputCache.delete(id);
      // Previously queued writes finish before deletion; later temporary
      // updates cannot pass the cache gate. Forget is already published: retain
      // the whole credential/configuration delete for retry, never restore it.
      enqueue(async () => {
        await store.speakers.deleteAdopted(id);
      }, `speaker:${id}:forget`);
      await tail;
    },

    async loadOutputs() {
      const markers = await store.speakers.loadIgnored();
      ignored.clear();
      for (const id of markers) ignored.add(id);
      const rows = (await store.speakers.loadAdopted()).map((row) => ({
        ...row,
        connectionStrategy: requireConnectionStrategy(
          row.connectionStrategy ?? DEFAULT_CONNECTION_STRATEGY,
        ),
      }));
      const memberships = new Map(
        (await store.speakers.loadMemberships()).map((
          row,
        ) => [row.speakerId, row]),
      );
      outputCache.clear();
      for (const row of rows) {
        const membership = memberships.get(row.id);
        outputCache.set(row.id, {
          ...row,
          playerId: membership?.playerId ?? null,
          linked: membership?.linked ?? true,
        });
      }
      return rows;
    },

    savedOutput: (id) => outputCache.get(id),

    ignoredOutputs: () => [...ignored],

    async setOutputIgnored(id, value) {
      requireOpen();
      const write = inTurn(async () => {
        await retryWrites();
        if (value) await store.speakers.saveIgnored(id);
        else await store.speakers.deleteIgnored(id);
        if (value) ignored.add(id);
        else ignored.delete(id);
      });
      observe(write);
      await write;
    },

    drain,
    health: () => ({ pendingWrites: acceptedWrites }),
    hasFailedWrites,
    close() {
      if (closeWork) return closeWork;
      if (!closed) {
        closed = true;
        cancelRetry();
        unsubscribe?.();
      }
      closeWork = policyWork.then(async () => {
        // Only this household owner can retry every accepted batch in order.
        // The caller keeps the store open until these finite attempts settle.
        for (let attempt = 0; attempt <= shutdownRetries; attempt++) {
          try {
            await drain();
            return;
          } catch (error) {
            if (attempt >= shutdownRetries) {
              log.event('persistence_shutdown_failed', {
                error,
                attempts: attempt + 1,
                pendingWrites: acceptedWrites,
                batches: pendingWrites.flatMap((group) =>
                  group.batches.map((batch) => batch.target)
                ),
              });
              throw error;
            }
            const delay = backoff[Math.min(attempt, backoff.length - 1)];
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }
        }
      }).catch((error) => {
        // Admission stays closed, but retained writes still belong to us.
        // Share each in-flight attempt; only a failed attempt may be retried.
        closeWork = undefined;
        throw error;
      });
      return closeWork;
    },
  };
}
