import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { source } from '#melofon/libraries.ts';
import { playerId } from '#melofon/players.ts';
import { queryExpectedVersion } from '#melofon/write-version.ts';

export default async function (request: HatRequest, context: HatContext) {
  const params = browseQuery(request, ['after', 'expectedVersion']);
  const after = params.get('after');
  if (after !== null && after !== 'current') {
    invalidField('after', 'after must be current');
  }
  const version = queryExpectedVersion(params);
  await core(async () => {
    const player = context.app.players.get(playerId(request.params.id));
    const by = source(request, context);
    await (after === null
      ? player.queueClear(by, version)
      : player.queueClearUpcoming(by, version));
  });
  return new Response(null, { status: 204 });
}
