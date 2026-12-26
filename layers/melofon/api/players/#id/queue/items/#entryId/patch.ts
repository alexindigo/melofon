import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { decodeNumericId } from '#melofon/ids.ts';
import { fields } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId, queueEntryPayload } from '#melofon/players.ts';
import { playbackMediaOptions } from '#melofon/now-playing.ts';
import { entryId, expectedVersion } from '#melofon/queue-edit.ts';

export default function (request: HatRequest, context: HatContext) {
  const body = fields(context, [
    'position',
    'where',
    'expectedVersion',
    'expectedCurrentEntryId',
  ]);
  const { where, position, expectedCurrentEntryId: observed } = body;
  if (where !== undefined) {
    if (where !== 'next' || position !== undefined) {
      invalidField(
        'where',
        'where must be next and cannot be combined with position',
      );
    }
  } else if (!Number.isSafeInteger(position) || Number(position) < 0) {
    invalidField('position', 'position must be a nonnegative integer');
  }
  const current = observed === null ? null : decodeNumericId(observed);
  if (
    observed !== undefined && (where !== undefined || current === undefined)
  ) {
    invalidField(
      'expectedCurrentEntryId',
      'A queue entry ID or null is allowed with position only',
    );
  }
  const version = expectedVersion(body.expectedVersion);
  const id = entryId(request.params.entryId);
  return core(async () => {
    const playback = context.app.players.get(playerId(request.params.id));
    const { entry, position: finalPosition } = await playback.queueMove(
      id,
      where === 'next' ? where : Number(position),
      { expectedVersion: version, expectedCurrentEntryId: current },
      source(request, context),
    );
    const media = await playbackMediaOptions(context, [entry]);
    return {
      entry: await queueEntryPayload(entry, finalPosition, media),
    } satisfies SentResponse<'PATCH /players/{id}/queue/items/{entryId}'>;
  });
}
