import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, fail } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId, playerSpeakerPayload } from '#melofon/players.ts';

export const allowEmptyJsonBody = true;

export default function (request: HatRequest, context: HatContext) {
  fields(context, []);
  const id = playerId(request.params.id);
  const { speakerId } = request.params;
  return core(async () => {
    await context.app.players.join(
      id,
      speakerId,
      source(request, context),
    );
    const member = context.app.players.members(id).find((row) =>
      row.id === speakerId
    );
    if (!member) fail(404, 'not_found', 'Speaker not found on this player');
    return { speaker: playerSpeakerPayload(member) };
  });
}
