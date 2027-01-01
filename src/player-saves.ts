// Player saves which wait behind each other are stored together.
import type { PlayerSave } from './store/players.ts';

/** What one publication changed of a player. A position that is still being
 * captured belongs to its own state, whichever save it ends up in. */
export type WaitingPlayerSave = Omit<PlayerSave, 'state'> & {
  state?: Promise<NonNullable<PlayerSave['state']>>;
};

/** What the database holds after `earlier` and then `later`: of each player the
 * last of each fact. No state in between is needed, since a queue always comes
 * with its state, and a state alone belongs to the queue before it. */
export function foldPlayerSaves(
  earlier: readonly WaitingPlayerSave[],
  later: readonly WaitingPlayerSave[],
): WaitingPlayerSave[] {
  const rows = new Map<number, WaitingPlayerSave>();
  for (const row of [...earlier, ...later]) {
    rows.set(row.playerId, { ...rows.get(row.playerId), ...row });
  }
  return [...rows.values()];
}

/** Waits for the captured position of the states which are left, if any. */
export function settlePlayerSaves(
  rows: readonly WaitingPlayerSave[],
): Promise<PlayerSave[]> {
  return Promise.all(
    rows.map(async ({ state, ...facts }) =>
      state ? { ...facts, state: await state } : facts
    ),
  );
}
