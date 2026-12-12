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
        kind: row.kind,
        user: { id: row.userId, username: row.username },
        client: row.client,
        appPlayerId: String(row.appPlayerId),
      }
      : {
        kind: row.kind,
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
  row: Pick<PlayerQueueEntry, 'facts'>,
  prefix: string,
) {
  const song = row.facts.kind === 'song'
    ? songDetail(row.facts.song, prefix)
    : null;
  return song === null
    ? {
      media: {
        kind: 'web',
        ...(row.facts.kind === 'web' && {
          title: row.facts.title,
          artistName: row.facts.artistName,
          durationMs: row.facts.durationMs,
          mode: row.facts.mode,
          isSeekable: row.facts.seekable,
          streamTitle: row.facts.streamTitle,
        }),
      },
    }
    : {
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
