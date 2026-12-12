import type {
  HatContext,
  HatRequest,
  PlayerPlayback,
  PlayerQueueEntry,
  PlayerRow,
} from './types.ts';
import { core, fail } from './errors.ts';
import { fields } from './input.ts';
import { decodeNumericId } from './ids.ts';
import { source } from './libraries.ts';
import { currentPlaybackPayload, queueMediaPayload } from './now-playing.ts';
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
) {
  return { id: String(id), name, isDefault, state: playbackState(status) };
}

export function playerSpeakerPayload(
  { id, name, linked }: { id: string; name: string; linked?: boolean },
) {
  return { id, name, isLinked: linked ?? true };
}

export function queueEntryPayload(entry: PlayerQueueEntry, position: number) {
  return {
    entryId: String(entry.id),
    position,
    reference: entry.reference.kind === 'url'
      ? { kind: 'url', url: entry.reference.url }
      : { kind: entry.reference.kind, id: entry.reference.id },
    ...queueMediaPayload(entry),
  };
}

export async function playerCommand(
  request: HatRequest,
  context: HatContext,
  command: 'play' | 'pause' | 'stop' | 'next' | 'previous' | 'restart',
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
export function playerPayload(context: HatContext, id: number) {
  const playback = context.app.players.get(id);
  const row = context.app.players.list().find((row) => row.id === id)!;
  const status = playback.playerView();
  const current = playback.serverNowPlayingView();
  return {
    ...playerSummary(row, status),
    queueVersion: playback.queueView().version,
    repeat: status.repeat,
    isConsumeEnabled: status.consume,
    isShuffleEnabled: status.shuffle,
    crossfadeMs: status.crossfadeMs,
    volume: status.volume,
    positionMs: status.itemProgressMs,
    durationMs: status.itemLengthMs,
    capabilities: {
      isLive: status.capabilities.live,
      isSeekable: status.capabilities.seekable,
    },
    current: current === null ? null : {
      entryId: String(current.entryId),
      ...currentPlaybackPayload(current),
    },
    speakers: context.app.players.members(id).map(playerSpeakerPayload),
  };
}
