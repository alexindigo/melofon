import type { HatContext, HatRequest } from '#melofon/types.ts';
import { requireSession } from '#melofon/auth.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { onePage } from '#melofon/list.ts';

export default async function (request: HatRequest, context: HatContext) {
  requireSession(context);
  browseQuery(request);
  const apiKeys = await core(() =>
    context.app.apiKeys.list(request.params.id, context.state.user.id)
  );
  return { apiKeys, ...onePage(apiKeys) };
}
