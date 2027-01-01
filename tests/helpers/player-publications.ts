/** Generated publications of two players, and what the database has to hold
 * after each of them. */
import type { Persistence } from '../../src/persistence.ts';
import type { PlayerSnapshot } from '../../src/store/playback.ts';
import type { Contents } from './kills.ts';
import { randomFrom } from './random-library.ts';

interface Player {
  name: string;
  volume: number;
  crossfadeMs: number;
  commandedAtMs: number | null;
  queue: number[];
  version: number;
  state: PlayerSnapshot | null;
  /** Whose entry it is which plays. */
  owned: [string, number] | null;
}
export type Household = Record<number, Player>;

const newPlayer = (name: string, volume: number): Player => ({
  name,
  volume,
  crossfadeMs: 0,
  commandedAtMs: null,
  queue: [],
  version: 0,
  state: null,
  owned: null,
});
export const newHousehold = (): Household => ({
  1: newPlayer('Home', 50),
  2: newPlayer('Kitchen', 50),
});
/** So few that they are taken again and again, also in another spelling. */
const NAMES = ['Home', 'home', 'Kitchen', 'KITCHEN', 'Attic'];
export const text = (household: Household) => JSON.stringify(household);

/** The same, read from the tables. */
export function stored(tables: Contents): string {
  const number = (value: string | null) =>
    value === null ? null : Number(value);
  const household: Household = {};
  for (const row of tables.players) {
    const id = Number(row.id);
    const state = tables.player_state.find((r) => r.player_id === row.id);
    const queue = tables.server_queue.filter((r) => r.player_id === row.id)
      .sort((a, b) => Number(a.pos) - Number(b.pos))
      .map((r) => Number(r.entry_id));
    // As `loadPlayerState` tells it: only of the entry which is there now.
    const owned = state?.owner_user_id && state.owner_entry_id !== null &&
      queue[Number(state.current_index)] === Number(state.owner_entry_id);
    household[id] = {
      name: row.name!,
      volume: Number(row.volume),
      crossfadeMs: Number(row.crossfade_ms),
      commandedAtMs: number(row.commanded_at_ms),
      queue,
      version: Number(
        tables.server_queue_state.find((r) => r.player_id === row.id)!.version,
      ),
      state: state
        ? {
          state: state.state as PlayerSnapshot['state'],
          currentIndex: number(state.current_index),
          positionMs: Number(state.position_ms),
          repeat: state.repeat as PlayerSnapshot['repeat'],
          shuffle: state.shuffle === 'true',
          consume: state.consume === 'true',
        }
        : null,
      owned: owned
        ? [state.owner_user_id!, Number(state.owner_entry_id)]
        : null,
    };
  }
  return text(household);
}

/** Publishes something new each time. Tells the receipt and what holds then. */
export function createPublisher(persistence: Persistence, seed: number) {
  const random = randomFrom(seed);
  const below = (n: number) => Math.floor(random() * n);
  const household = newHousehold();
  const engines = { 1: persistence.forPlayer(1), 2: persistence.forPlayer(2) };
  let nextId = 1;
  let step = 0;
  /** One publication changes one name, as someone who renames a player. */
  let isRenamed = false;
  function change(id: 1 | 2) {
    const player = household[id], engine = engines[id];
    switch (below(6)) {
      case 0:
        player.volume = below(101);
        return engine.saveVolume!(player.volume);
      case 1:
        player.crossfadeMs = below(12) * 1000;
        return engine.saveCrossfade!(player.crossfadeMs);
      case 2:
        player.commandedAtMs = 1000 + step;
        return engine.saveCommand!(player.commandedAtMs);
      case 3: {
        if (isRenamed) break;
        isRenamed = true;
        const other = household[id === 1 ? 2 : 1].name.toLowerCase();
        const free = NAMES.filter((name) => name.toLowerCase() !== other);
        player.name = free[below(free.length)];
        return engine.saveName(player.name);
      }
    }
    const isQueue = below(3) > 0;
    if (isQueue) {
      player.queue = player.queue.filter(() => below(4) > 0);
      for (let n = below(3); n >= 0; n--) player.queue.push(nextId++);
      player.version++;
    }
    const currentIndex = player.queue.length
      ? below(player.queue.length)
      : null;
    const owner = below(2) ? `user ${below(2)}` : null;
    const observed: PlayerSnapshot = {
      state: 'pause',
      currentIndex,
      positionMs: below(9000),
      repeat: 'off',
      shuffle: false,
      consume: below(2) === 1,
    };
    // Sometimes the place is known later than the rest, or never.
    const kind = below(4), late = below(9000);
    const position = kind === 0
      ? new Promise<number>((done) => setTimeout(() => done(late), 1))
      : kind === 1
      ? Promise.reject(new Error('no place'))
      : undefined;
    position?.catch(() => {});
    player.state = {
      ...observed,
      positionMs: kind === 0 ? late : observed.positionMs,
    };
    player.owned = owner !== null && currentIndex !== null
      ? [owner, player.queue[currentIndex]]
      : null;
    const state = { ...observed, ownerUserId: owner };
    if (!isQueue) return engine.saveState(state, position);
    engine.saveQueue(
      {
        items: player.queue.map((id) => ({
          id,
          reference: { kind: 'song', id: `song ${id}` },
        })),
        nextId,
        version: player.version,
      },
      state,
      position,
    );
  }
  return {
    publish() {
      step++;
      isRenamed = false;
      const { saved } = persistence.publishedCommands.publish(() => {
        for (const id of below(3) ? [1 + below(2)] : [1, 2]) {
          for (let n = below(3); n >= 0; n--) change(id as 1 | 2);
        }
      });
      return { saved, after: text(household) };
    },
  };
}
