import type { NowPlayingViewRow, PlayerQueueEntry } from './types.ts';
import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import { songDetail } from './browse-payloads.ts';
import { playbackState } from './playback-state.ts';

type ServerRow = Extract<NowPlayingViewRow, { kind: 'server' }>;

/** Reuse catalog labels, explicitly selecting household-safe display facts. */
export function nowPlayingPayload(
  row: NowPlayingViewRow,
  prefix: string,
  observedAtMs: number,
): Sent<wire.ServerNowPlaying | wire.AppNowPlaying> {
  if (row.kind === 'server') {
    return {
      ...currentPlaybackPayload(row, prefix, observedAtMs),
      state: playbackState(row),
    };
  }
  return {
    playbackSource: row.kind,
    user: { id: row.userId, username: row.username },
    client: row.client,
    appPlayerId: String(row.appPlayerId),
    ...playbackFacts(row, prefix, observedAtMs),
    state: playbackState({ state: row.state }),
  };
}

/** Player detail already has a state at the top level. */
export function currentPlaybackPayload(
  row: ServerRow,
  prefix: string,
  observedAtMs: number,
): Sent<wire.ServerPlayback & wire.PlaybackClock> {
  return {
    playbackSource: row.kind,
    label: row.label,
    playerId: String(row.playerId),
    playerName: row.playerName,
    commander: row.commander,
    speakers: row.speakers.map(({ id, name }) => ({ id, name })),
    ...playbackFacts(row, prefix, observedAtMs),
  };
}

/** The media and clock that household and app playback share. */
function playbackFacts(
  row: NowPlayingViewRow,
  prefix: string,
  observedAtMs: number,
): Sent<wire.PlaybackMedia & wire.PlaybackClock> {
  return {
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
): Sent<wire.PlaybackMedia> {
  if (row.facts.kind === 'song') {
    const song = songDetail(row.facts.song, prefix);
    return {
      kind: 'song',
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
  if (!('reference' in row) || row.reference.kind === 'song') {
    throw new Error('Missing web media reference');
  }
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
