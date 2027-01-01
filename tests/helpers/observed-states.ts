import type { Store } from '../../src/store/index.ts';
import type { PlayerSnapshot } from '../../src/store/playback.ts';

/** The same store, where `save` decides about every state of a player that is
 * saved: by itself, or together with what waited beside it. */
export function observeStates(
  store: Pick<Store, 'playback' | 'players'>,
  save: (
    playerId: number,
    state: PlayerSnapshot,
    store: () => Promise<void>,
  ) => Promise<void>,
): Pick<Store, 'playback' | 'players'> {
  const { saveState } = store.playback, { saveChanges } = store.players;
  return {
    playback: {
      ...store.playback,
      saveState: (id, state) => save(id, state, () => saveState(id, state)),
    },
    players: {
      ...store.players,
      saveChanges(changes) {
        const row = changes.players?.find((row) => row.state);
        const all = () => saveChanges(changes);
        return row ? save(row.playerId, row.state!, all) : all();
      },
    },
  };
}
