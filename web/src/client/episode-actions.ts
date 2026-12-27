import type { PlaybackTarget } from '../protocol/playback.ts';
import type { Episode, Podcast } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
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
  api: Pick<ApiClient, 'generation'>;
  available(): boolean;
  target(): Pick<PlaybackTarget, 'kind' | 'state' | 'seek' | 'command'>;
  write(
    episode: Episode,
    body: { positionMs: number } | { isPlayed: boolean },
  ): Promise<unknown>;
  play(episode: Episode, podcast: Pick<Podcast, 'id' | 'title'>): Promise<void>;
  reportError(error: unknown): void;
}) {
  let lifetime = 0;
  function admitted() {
    if (!ports.available()) {
      throw new Error('Podcast management is unavailable.');
    }
  }
  function context() {
    admitted();
    const at = lifetime;
    const generation = ports.api.generation;
    return () =>
      at === lifetime && generation === ports.api.generation &&
      ports.available();
  }
  async function startOver(
    episode: Episode,
    podcast: Pick<Podcast, 'id' | 'title'>,
  ) {
    try {
      const active = context();
      const target = ports.target();
      const id = target.state.selectedId;
      if (!id) throw new Error('Choose an available player first.');
      const applies = () =>
        active() && ports.target() === target &&
        target.state.selectedId === id;
      const current = target.state.player?.current;
      const state = target.state.player?.state;
      if (
        current?.kind === 'episode' && current.episode.id === episode.id &&
        (state === 'playing' || state === 'paused')
      ) {
        const entryId = current.entryId;
        await target.seek(0);
        if (applies() && target.state.player?.current?.entryId === entryId) {
          await target.command('play');
        }
      } else {
        await ports.write(episode, { positionMs: 0 });
        if (applies()) await ports.play(episode, podcast);
      }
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
      lifetime++;
    },
  };
}
