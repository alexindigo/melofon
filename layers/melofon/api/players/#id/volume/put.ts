import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { volume } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId, playerPayload } from '#melofon/players.ts';

export default function (request: HatRequest, context: HatContext) {
  const value = volume(context);
  const id = playerId(request.params.id);
  return core(async () => {
    await context.app.players.get(id).setVolume(
      { volume: value },
      source(request, context),
    );
    return {
      player: await playerPayload(context, id),
    } satisfies SentResponse<'PUT /players/{id}/volume'>;
  });
}
