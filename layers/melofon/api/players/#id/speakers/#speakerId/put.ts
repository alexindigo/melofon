import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, fail, invalidField } from '#melofon/errors.ts';
import { decodeNumericId } from '#melofon/ids.ts';
import { fields } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId, playerSpeakerPayload } from '#melofon/players.ts';

export const allowEmptyJsonBody = true;

export default function (request: HatRequest, context: HatContext) {
  const { expectedOwner: raw } = fields(context, ['expectedOwner']);
  const expectedOwner = raw === null ? null : decodeNumericId(raw);
  if (raw !== undefined && expectedOwner === undefined) {
    invalidField('expectedOwner', 'Expected a player ID or null');
  }
  const id = playerId(request.params.id);
  const { speakerId } = request.params;
  return core(async () => {
    await context.app.players.join(
      id,
      speakerId,
      source(request, context),
      expectedOwner,
    );
    const member = context.app.players.members(id).find((row) =>
      row.id === speakerId
    );
    if (!member) fail(404, 'not_found', 'Speaker not found on this player');
    return {
      speaker: playerSpeakerPayload(member),
    } satisfies SentResponse<'PUT /players/{id}/speakers/{speakerId}'>;
  });
}
