import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, fail, invalidField } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId, playerSpeakerPayload } from '#melofon/players.ts';

export default function (request: HatRequest, context: HatContext) {
  const { linked } = fields(context, ['linked']);
  if (typeof linked !== 'boolean') {
    invalidField('linked', 'linked must be a boolean');
  }
  const id = playerId(request.params.id);
  const { speakerId } = request.params;
  return core(async () => {
    await context.app.players.setLinked(
      id,
      speakerId,
      linked,
      source(request, context),
    );
    const member = context.app.players.members(id).find((row) =>
      row.id === speakerId
    );
    if (!member) fail(404, 'not_found', 'Speaker not found on this player');
    return { speaker: playerSpeakerPayload(member) };
  });
}
