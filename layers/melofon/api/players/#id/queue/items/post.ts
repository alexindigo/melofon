import type { SentResponse } from '#protocol/responses.ts';
import type {
  HatContext,
  HatRequest,
  PlayerQueueReference,
} from '#melofon/types.ts';
import { core, invalidField, unknownField } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId, queueEntryPayload } from '#melofon/players.ts';
import { playbackMediaOptions } from '#melofon/now-playing.ts';
import { addQueueDestination, expectedVersion } from '#melofon/queue-edit.ts';

export function reference(value: unknown): PlayerQueueReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalidField('references', 'Invalid queue reference');
  }
  const row = value as Record<string, unknown>;
  if (row.kind === 'episode') {
    invalidField(
      'references',
      'Episode queue references are not supported yet',
    );
  }
  const keys = row.kind === 'url'
    ? ['kind', 'url']
    : row.kind === 'folder'
    ? ['kind', 'libraryId', 'path']
    : ['kind', 'id'];
  const unknown = Object.keys(row).find((key) => !keys.includes(key));
  if (unknown !== undefined) unknownField(unknown, 'Unknown reference field');
  if (row.kind === 'url' && typeof row.url === 'string' && row.url) {
    return { kind: row.kind, url: row.url };
  }
  if (
    row.kind === 'folder' && typeof row.libraryId === 'string' &&
    row.libraryId && typeof row.path === 'string'
  ) {
    return { kind: row.kind, libraryId: row.libraryId, path: row.path };
  }
  if (
    (row.kind === 'song' || row.kind === 'album' || row.kind === 'artist' ||
      row.kind === 'playlist' || row.kind === 'station') &&
    typeof row.id === 'string' && row.id
  ) {
    return { kind: row.kind, id: row.id };
  }
  invalidField('references', 'Invalid queue reference');
}

export default async function (request: HatRequest, context: HatContext) {
  const body = fields(context, [
    'references',
    'where',
    'clear',
    'startPlaying',
    'expectedVersion',
  ]);
  if (!Array.isArray(body.references) || !body.references.length) {
    invalidField('references', 'references must be a nonempty array');
  }
  const references = body.references.map(reference);
  for (const key of ['clear', 'startPlaying']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') {
      invalidField(key, `${key} must be a boolean`);
    }
  }
  const where = addQueueDestination(body.where);
  const version = expectedVersion(body.expectedVersion);
  return await core(async () => {
    const playback = context.app.players.get(playerId(request.params.id));
    const added = await playback.queueAddReferences(references, {
      where,
      clear: body.clear as boolean | undefined,
      startPlaying: body.startPlaying as boolean | undefined,
      expectedVersion: version,
    }, source(request, context));
    const queue = playback.queueView();
    const positions = new Map(
      queue.items.map((entry, index) => [entry.id, index]),
    );
    const media = await playbackMediaOptions(context, added);
    return Response.json(
      {
        version: queue.version,
        count: added.length,
        items: await Promise.all(
          added.map((entry) =>
            queueEntryPayload(entry, positions.get(entry.id)!, media)
          ),
        ),
      } satisfies SentResponse<'POST /players/{id}/queue/items'>,
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  });
}
