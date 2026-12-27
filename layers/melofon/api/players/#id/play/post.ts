import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { fields, optionalText } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId } from '#melofon/players.ts';
import { entryId } from '#melofon/queue-edit.ts';

export const allowEmptyJsonBody = true;

export default async function (request: HatRequest, context: HatContext) {
  const named = optionalText(fields(context, ['entryId']), 'entryId');
  const entry = named === undefined ? undefined : entryId(named);
  await core(async () => {
    const player = context.app.players.get(playerId(request.params.id));
    const by = source(request, context);
    await (entry === undefined ? player.play(by) : player.playEntry(entry, by));
  });
  return new Response(null, { status: 204 });
}
