import type { NowPlayingViewRow, PlayerQueueEntry } from './types.ts';
import { songDetail } from './browse-payloads.ts';
import { playbackState } from './playback-state.ts';

/** Reuse catalog labels, explicitly selecting household-safe display facts. */
export function nowPlayingPayload(
  row: NowPlayingViewRow,
  prefix: string,
  observedAtMs: number,
) {
  return {
    ...currentPlaybackPayload(row, prefix, observedAtMs),
    state: playbackState({
      state: row.state,
      stoppedAtBookmark: row.kind === 'server'
        ? row.stoppedAtBookmark
        : undefined,
    }),
  };
}

/** Player detail already has a state at the top level. */
export function currentPlaybackPayload(
  row: NowPlayingViewRow,
  prefix: string,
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
    ...queueMediaPayload(row, prefix),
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
export function queueMediaPayload(
  row: PlayerQueueEntry | NowPlayingViewRow,
  prefix: string,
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
