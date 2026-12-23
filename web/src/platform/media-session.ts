import type {
  PlaybackDetails,
  TransportCommand,
} from '../protocol/playback.ts';
import type { Artwork, PlaybackSong } from '../protocol/types.ts';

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
  let current: PlaybackSong | string | null = null;
  let artworkUrl: string | undefined;
  return (player: PlaybackDetails | null, art: Artwork | null) => {
    if (!session) return;
    const song = player?.current?.kind === 'song' ? player.current.song : null;
    const station = player?.current?.kind === 'station'
      ? player.current.media.title
      : null;
    const next = song ?? station;
    const cover = next ? art?.url : undefined;
    if (next !== current || cover !== artworkUrl) {
      if (typeof MediaMetadata !== 'undefined') {
        session.metadata = next
          ? new MediaMetadata({
            title: song?.label ?? station ?? '',
            album: song?.albumLabel ?? '',
            artist: song?.artistLabel ?? '',
            artwork: cover ? [{ src: cover }] : [],
          })
          : null;
      }
      if (typeof next !== typeof current || !!next !== !!current) {
        for (const [action, handler] of handlers) {
          try {
            session.setActionHandler(
              action,
              song || (station && (action === 'play' || action === 'pause'))
                ? handler
                : null,
            );
          } catch { /* optional action */ }
        }
      }
      current = next;
      artworkUrl = cover;
    }
    session.playbackState = player?.state === 'playing'
      ? 'playing'
      : next
      ? 'paused'
      : 'none';
  };
}
