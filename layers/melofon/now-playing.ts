import type {
  ArtworkRef,
  HatContext,
  NowPlayingViewRow,
  PlayerQueueEntry,
} from './types.ts';
import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import { artworkFacts } from './artwork-facts.ts';
import { songDetail } from './browse-payloads.ts';
import { playbackState } from './playback-state.ts';

type ServerRow = Extract<NowPlayingViewRow, { kind: 'server' }>;

export interface PlaybackMediaOptions {
  prefix: string;
  artwork: ReturnType<typeof artworkFacts>;
}

/** For the payloads of these rows, whose artwork is described together. */
export async function playbackMediaOptions(
  context: HatContext,
  rows: readonly (PlayerQueueEntry | NowPlayingViewRow)[],
): Promise<PlaybackMediaOptions> {
  const prefix = await context.app.publicAddress.prefix();
  const covers = rows.flatMap<ArtworkRef>(({ facts }) => {
    switch (facts.kind) {
      case 'song':
        return [{ kind: 'song' as const, id: facts.song.id }];
      case 'episode':
        return [{ kind: 'podcast' as const, id: facts.channelId }];
      case 'web':
        return [];
    }
  });
  return { prefix, artwork: artworkFacts(context, prefix, covers, true) };
}

/** Reuse catalog labels, explicitly selecting household-safe display facts. */
export async function nowPlayingPayload(
  row: NowPlayingViewRow,
  media: PlaybackMediaOptions,
  observedAtMs: number,
): Promise<Sent<wire.ServerNowPlaying | wire.AppNowPlaying>> {
  if (row.kind === 'server') {
    return {
      ...await currentPlaybackPayload(row, media, observedAtMs),
      state: playbackState(row),
    };
  }
  return {
    playbackSource: row.kind,
    user: { id: row.userId, username: row.username },
    client: row.client,
    appPlayerId: String(row.appPlayerId),
    ...await playbackFacts(row, media, observedAtMs),
    state: playbackState({ state: row.state }),
  };
}

/** Player detail already has a state at the top level. */
export async function currentPlaybackPayload(
  row: ServerRow,
  media: PlaybackMediaOptions,
  observedAtMs: number,
): Promise<Sent<wire.ServerPlayback & wire.PlaybackClock>> {
  return {
    playbackSource: row.kind,
    label: row.label,
    playerId: String(row.playerId),
    playerName: row.playerName,
    commander: row.commander,
    speakers: row.speakers.map(({ id, name }) => ({ id, name })),
    ...await playbackFacts(row, media, observedAtMs),
  };
}

/** The media and clock that household and app playback share. */
async function playbackFacts(
  row: NowPlayingViewRow,
  media: PlaybackMediaOptions,
  observedAtMs: number,
): Promise<Sent<wire.PlaybackMedia & wire.PlaybackClock>> {
  return {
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
): Promise<Sent<wire.PlaybackMedia>> {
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
        artwork: await artwork({ kind: 'song', id: song.id }),
      },
    };
  }
  if (row.facts.kind === 'episode') {
    if (!('reference' in row) || row.reference.kind !== 'episode') {
      throw new Error('Missing episode reference');
    }
    return {
      kind: 'episode',
      episode: {
        id: row.reference.id,
        title: row.facts.title,
        podcastId: row.facts.channelId,
        podcastTitle: row.facts.artistName,
        durationMs: row.facts.durationMs,
        artwork: await artwork({ kind: 'podcast', id: row.facts.channelId }),
      },
    };
  }
  if (
    !('reference' in row) || row.reference.kind === 'song' ||
    row.reference.kind === 'episode'
  ) {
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
