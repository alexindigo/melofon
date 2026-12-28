import type {
  PlaybackDetails,
  TransportCommand,
} from '../protocol/playback.ts';
import type {
  Artwork,
  PlaybackEpisode,
  PlaybackSong,
} from '../protocol/types.ts';

export function createMediaSession(session: MediaSession | undefined, ports: {
  command(command: TransportCommand): void;
  seek(position: number): void;
  position(): number;
}) {
  const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
    ['play', () => ports.command('play')],
    ['pause', () => ports.command('pause')],
    ['previoustrack', () => ports.command('previous')],
    ['nexttrack', () => ports.command('next')],
    ['seekto', ({ seekTime }) => {
      if (seekTime !== undefined) ports.seek(seekTime * 1000);
    }],
    [
      'seekbackward',
      ({ seekOffset }) =>
        ports.seek(ports.position() - (seekOffset ?? 10) * 1000),
    ],
    [
      'seekforward',
      ({ seekOffset }) =>
        ports.seek(ports.position() + (seekOffset ?? 10) * 1000),
    ],
  ];
  let current: PlaybackSong | PlaybackEpisode | string | null = null;
  let artworkUrl: string | undefined;
  let kind: string | undefined;
  function syncPosition(player: PlaybackDetails | null) {
    if (!session?.setPositionState) return;
    if (player?.current?.kind === 'episode' && player.durationMs > 0) {
      session.setPositionState({
        duration: player.durationMs / 1000,
        position: Math.min(player.durationMs, Math.max(0, ports.position())) /
          1000,
        playbackRate: 1,
      });
    } else session.setPositionState();
  }
  return (player: PlaybackDetails | null, art: Artwork | null) => {
    if (!session) return;
    const song = player?.current?.kind === 'song' ? player.current.song : null;
    const station = player?.current?.kind === 'station'
      ? player.current.media.title
      : null;
    const episode = player?.current?.kind === 'episode'
      ? player.current.episode
      : null;
    const next = song ?? episode ?? station;
    const cover = next ? art?.url : undefined;
    if (next !== current || cover !== artworkUrl) {
      if (typeof MediaMetadata !== 'undefined') {
        session.metadata = next
          ? new MediaMetadata({
            title: song?.label ?? episode?.title ?? episode?.podcastTitle ??
              station ?? '',
            album: song?.albumLabel ?? '',
            artist: song?.artistLabel ?? episode?.podcastTitle ?? '',
            artwork: cover ? [{ src: cover }] : [],
          })
          : null;
      }
      if (kind !== player?.current?.kind || !!next !== !!current) {
        for (const [action, handler] of handlers) {
          try {
            session.setActionHandler(
              action,
              song ||
                (episode && action !== 'previoustrack' &&
                  action !== 'nexttrack') ||
                (station && (action === 'play' || action === 'pause'))
                ? handler
                : null,
            );
          } catch { /* optional action */ }
        }
      }
      current = next;
      artworkUrl = cover;
      kind = player?.current?.kind;
    }
    session.playbackState = player?.state === 'playing'
      ? 'playing'
      : next
      ? 'paused'
      : 'none';
    syncPosition(player);
  };
}
