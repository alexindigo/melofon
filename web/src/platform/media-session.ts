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
  let current: PlaybackSong | null = null;
  let artworkUrl: string | undefined;
  return (player: PlaybackDetails | null, art: Artwork | null) => {
    if (!session) return;
    const song = player?.current?.kind === 'song' ? player.current.song : null;
    const cover = song ? art?.url : undefined;
    if (song !== current || cover !== artworkUrl) {
      if (typeof MediaMetadata !== 'undefined') {
        session.metadata = song
          ? new MediaMetadata({
            title: song.label,
            album: song.albumLabel ?? '',
            artist: song.artistLabel,
            artwork: cover ? [{ src: cover }] : [],
          })
          : null;
      }
      if (!!song !== !!current) {
        for (const [action, handler] of handlers) {
          try {
            session.setActionHandler(action, song ? handler : null);
          } catch { /* optional action */ }
        }
      }
      current = song;
      artworkUrl = cover;
    }
    session.playbackState = player?.state === 'playing'
      ? 'playing'
      : song
      ? 'paused'
      : 'none';
  };
}
