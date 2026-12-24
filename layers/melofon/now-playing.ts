import type {
  HatContext,
  NowPlayingViewRow,
  PlayerQueueEntry,
} from './types.ts';
import { artworkFacts } from './artwork-facts.ts';
import { songDetail } from './browse-payloads.ts';
import { playbackState } from './playback-state.ts';

export interface PlaybackMediaOptions {
  prefix: string;
  artwork: ReturnType<typeof artworkFacts>;
}

export async function playbackMediaOptions(
  context: HatContext,
): Promise<PlaybackMediaOptions> {
  const prefix = await context.app.publicAddress.prefix();
  return { prefix, artwork: artworkFacts(context, prefix) };
}

/** Reuse catalog labels, explicitly selecting household-safe display facts. */
export async function nowPlayingPayload(
  row: NowPlayingViewRow,
  media: PlaybackMediaOptions,
  observedAtMs: number,
) {
  return {
    ...await currentPlaybackPayload(row, media, observedAtMs),
    state: playbackState({
      state: row.state,
      stoppedAtBookmark: row.kind === 'server'
        ? row.stoppedAtBookmark
        : undefined,
    }),
  };
}

/** Player detail already has a state at the top level. */
export async function currentPlaybackPayload(
  row: NowPlayingViewRow,
  media: PlaybackMediaOptions,
  observedAtMs: number,
) {
  return {
    ...(row.kind === 'app'
      ? {
        playbackSource: row.kind,
        user: { id: row.userId, username: row.username },
        client: row.client,
        appPlayerId: String(row.appPlayerId),
      }
      : {
        playbackSource: row.kind,
        label: row.label,
        playerId: String(row.playerId),
        playerName: row.playerName,
        commander: row.commander,
        speakers: row.speakers.map(({ id, name }) => ({ id, name })),
      }),
    ...await queueMediaPayload(row, media),
    positionMs: row.positionMs,
    positionAtMs: row.state === 'paused'
      ? observedAtMs
      : row.positionAtMs ?? observedAtMs,
    startedAtMs: row.startedAtMs,
    reportedAtMs: row.reportedAtMs,
    playbackRate: row.playbackRate,
  };
}

/** Queue and current rows share safe display facts, never resolved source URLs. */
export async function queueMediaPayload(
  row: PlayerQueueEntry | NowPlayingViewRow,
  { prefix, artwork }: PlaybackMediaOptions,
) {
  if (row.facts.kind === 'song') {
    const song = songDetail(row.facts.song, prefix);
    return {
      kind: 'song' as const,
      song: {
        id: song.id,
        title: song.title,
        label: song.label,
        albumId: song.albumId,
        albumName: song.albumName,
        albumLabel: song.albumLabel,
        artistId: song.artistId,
        artistName: song.artistName,
        artistLabel: song.artistLabel,
        durationMs: song.durationMs,
        isVideo: song.isVideo,
        streamUrl: song.streamUrl,
        hlsUrl: song.hlsUrl,
        artwork: await artwork({ kind: 'song', id: song.id }),
      },
    };
  }
  if (!('reference' in row)) throw new Error('Missing web media reference');
  return {
    kind: row.reference.kind,
    media: {
      title: row.facts.title,
      artistName: row.facts.artistName,
      durationMs: row.facts.durationMs,
      mode: row.facts.mode,
      isSeekable: row.facts.seekable,
      streamTitle: row.facts.streamTitle,
    },
  };
}
