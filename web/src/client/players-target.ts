import type { PlaybackTarget } from '../protocol/playback.ts';
import { type createPlayers, projectedPosition } from './players.ts';
import type { Queue } from './queue.ts';

export function createPlayersTarget(
  players: ReturnType<typeof createPlayers>,
  queue: Queue,
  clockOffsetMs: () => number,
): PlaybackTarget {
  return {
    kind: 'household',
    get state() {
      return players.state;
    },
    queue,
    position(nowMs) {
      const player = players.state.player;
      return player ? projectedPosition(player, nowMs, clockOffsetMs()) : 0;
    },
    command: players.command,
    seek: players.seek,
    setShuffle: players.setShuffle,
    setRepeat: players.setRepeat,
    beginVolume: players.beginVolume,
    previewVolume: players.previewVolume,
    setVolume: players.setVolume,
    commitUnchangedVolume(volume) {
      return volume === 0;
    },
    endVolume: players.endVolume,
    captureQueueTarget: players.captureQueueTarget,
    captureQueueSongs() {
      const id = players.state.selectedId;
      return id ? queue.captureSongs(id) : null;
    },
  };
}
