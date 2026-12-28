import type { PlaybackTarget } from '../protocol/playback.ts';
import type { Episode, Podcast } from '../protocol/types.ts';
import { durationText } from './library-display.ts';

export interface EpisodeMenuOptions {
  progress: boolean;
  canPlay: boolean;
  targetKind: PlaybackTarget['kind'];
  row: boolean;
}

export function episodePlayDisabled(
  removing: boolean,
  target: Pick<PlaybackTarget, 'kind' | 'state'>,
): boolean {
  return removing || (target.kind === 'local' && target.state.busy);
}

export function episodeProgressText(episode: Episode): string {
  if (episode.progress?.isPlayed) return 'Played';
  if (
    !episode.progress || episode.progress.positionMs <= 0 || !episode.durationMs
  ) return '';
  return `${
    durationText(Math.max(0, episode.durationMs - episode.progress.positionMs))
  } left`;
}

export function episodeMenuPolicy(
  episode: Episode,
  options: EpisodeMenuOptions,
) {
  const queue = options.row && options.canPlay && !!episode.streamUrl &&
    options.targetKind === 'household';
  const mark = options.progress
    ? {
      value: !episode.progress?.isPlayed,
      label: episode.progress?.isPlayed
        ? 'Mark as not played'
        : 'Mark as played',
    }
    : null;
  return {
    startOver: options.progress && !!episode.progress &&
      episode.progress.positionMs > 0 && !episode.progress.isPlayed,
    queue,
    visible: queue || !!mark,
    mark,
  };
}

export function createEpisodeActions(ports: {
  available(): boolean;
  write(
    episode: Episode,
    body: { positionMs: number } | { isPlayed: boolean },
  ): Promise<unknown>;
  startOver(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
    signal: AbortSignal,
  ): Promise<void>;
  reportError(error: unknown): void;
}) {
  let lifetime = new AbortController();
  function admitted() {
    if (!ports.available()) {
      throw new Error('Podcast management is unavailable.');
    }
  }
  function context() {
    admitted();
    return lifetime.signal;
  }
  async function startOver(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
  ) {
    try {
      await ports.startOver(episode, podcast, context());
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        ports.reportError(error);
      }
    }
  }
  async function mark(episode: Episode, isPlayed: boolean) {
    try {
      admitted();
      await ports.write(episode, { isPlayed });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        ports.reportError(error);
      }
    }
  }
  return {
    startOver,
    mark,
    reset() {
      lifetime.abort();
      lifetime = new AbortController();
    },
  };
}
