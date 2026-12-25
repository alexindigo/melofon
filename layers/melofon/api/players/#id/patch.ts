import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { fields, optionalText } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId, playerPayload } from '#melofon/players.ts';

export default async function (request: HatRequest, context: HatContext) {
  const id = playerId(request.params.id);
  const body = fields(context, [
    'name',
    'repeat',
    'isConsumeEnabled',
    'isShuffleEnabled',
    'crossfadeMs',
  ]);
  const name = optionalText(body, 'name');
  const repeat = body.repeat;
  const consume = body.isConsumeEnabled;
  const shuffle = body.isShuffleEnabled;
  const crossfadeMs = body.crossfadeMs;
  if (
    name === undefined && repeat === undefined && consume === undefined &&
    shuffle === undefined && crossfadeMs === undefined
  ) {
    invalidField(
      'body',
      'Provide name, repeat, isConsumeEnabled, isShuffleEnabled or crossfadeMs',
    );
  }
  if (
    repeat !== undefined && repeat !== 'off' && repeat !== 'all' &&
    repeat !== 'single'
  ) invalidField('repeat', 'repeat must be off, all or single');
  if (consume !== undefined && typeof consume !== 'boolean') {
    invalidField('isConsumeEnabled', 'isConsumeEnabled must be a boolean');
  }
  if (shuffle !== undefined && typeof shuffle !== 'boolean') {
    invalidField('isShuffleEnabled', 'isShuffleEnabled must be a boolean');
  }
  const player = await core(async () => {
    await context.app.players.patch(id, {
      name,
      repeat,
      consume,
      shuffle,
      crossfadeMs,
    }, source(request, context));
    return playerPayload(context, id);
  });
  return Response.json(
    { player } satisfies SentResponse<'PATCH /players/{id}'>,
    {
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
