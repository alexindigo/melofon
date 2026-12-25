import type { PlaybackState } from '#protocol/types.ts';

export type { PlaybackState };

/** Translate core transport and clock views at the native wire boundary. */
export function playbackState({ state, stoppedAtBookmark }: {
  state: 'play' | 'pause' | 'stop' | PlaybackState;
  stoppedAtBookmark?: true;
}): PlaybackState {
  switch (state) {
    case 'play':
      return 'playing';
    case 'pause':
    case 'paused':
      return stoppedAtBookmark ? 'stopped' : 'paused';
    case 'stop':
      return 'stopped';
    default:
      return state;
  }
}
