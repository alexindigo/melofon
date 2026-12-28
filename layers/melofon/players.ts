import type {
  HatContext,
  HatRequest,
  PlayerPlayback,
  PlayerQueueEntry,
  PlayerRow,
} from './types.ts';
import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import { core, fail } from './errors.ts';
import { fields } from './input.ts';
import { decodeNumericId } from './ids.ts';
import { source } from './libraries.ts';
import {
  currentPlaybackPayload,
  type PlaybackMediaOptions,
  playbackMediaOptions,
  queueMediaPayload,
} from './now-playing.ts';
import { playbackState } from './playback-state.ts';

export function playerId(raw: string): number {
  const id = decodeNumericId(raw);
  if (id === undefined) {
    fail(404, 'not_found', 'Player not found');
  }
  return id;
}

export function playerSummary(
  { id, name, isDefault }: PlayerRow,
  status: ReturnType<PlayerPlayback['playerView']>,
): Sent<wire.PlayerSummary> {
  return { id: String(id), name, isDefault, state: playbackState(status) };
}

export function playerSpeakerPayload(
  { id, name, linked }: { id: string; name: string; linked?: boolean },
): Sent<wire.PlayerSpeaker> {
  return { id, name, isLinked: linked ?? true };
}

export async function queueEntryPayload(
  entry: PlayerQueueEntry,
  position: number,
  media: PlaybackMediaOptions,
): Promise<Sent<wire.QueueItem>> {
  return {
    entryId: String(entry.id),
    position,
    reference: entry.reference.kind === 'url'
      ? { kind: 'url', url: entry.reference.url }
      : { kind: entry.reference.kind, id: entry.reference.id },
    ...await queueMediaPayload(entry, media),
  };
}

export async function playerCommand(
  request: HatRequest,
  context: HatContext,
  command: 'pause' | 'stop' | 'next' | 'previous' | 'restart',
) {
  fields(context, []);
  await core(async () => {
    await context.app.players.get(playerId(request.params.id))[command](
      source(request, context),
    );
  });
  return new Response(null, { status: 204 });
}

/** Encode only household-safe facts, never source paths or private provenance. */
export async function playerPayload(
  context: HatContext,
  id: number,
): Promise<Sent<wire.PlayerDetails>> {
  const playback = context.app.players.get(id);
  const shuffleMethod = await playback.shuffleMethod();
  const status = await playback.playerSnapshot();
  const row = context.app.players.list().find((row) => row.id === id);
  if (row === undefined) {
    fail(404, 'not_found', 'Player not found');
  }
  const current = playback.serverNowPlayingView();
  const queueVersion = playback.queueView().version;
  const speakers = context.app.players.members(id).map(playerSpeakerPayload);
  const media = await playbackMediaOptions(
    context,
    current === null ? [] : [current],
  );
  const observedAtMs = Date.now();
  return {
    ...playerSummary(row, status),
    queueVersion,
    repeat: status.repeat,
    isConsumeEnabled: status.consume,
    isShuffleEnabled: status.shuffle,
    shuffleMethod,
    crossfadeMs: status.crossfadeMs,
    volume: status.volume,
    positionMs: status.itemProgressMs,
    positionAtMs: status.positionAtMs ?? observedAtMs,
    durationMs: status.itemLengthMs,
    capabilities: {
      isLive: status.capabilities.live,
      isSeekable: status.capabilities.seekable,
    },
    current: current === null ? null : {
      entryId: String(current.entryId),
      ...await currentPlaybackPayload(current, media, observedAtMs),
    },
    speakers,
  };
}
