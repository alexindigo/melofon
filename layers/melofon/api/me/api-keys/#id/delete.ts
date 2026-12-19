import type { HatContext, HatRequest } from '#melofon/types.ts';
import { requireSession } from '#melofon/auth.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  requireSession(context);
  browseQuery(request);
  await core(() =>
    context.app.apiKeys.revokeOwn(context.state.user.id, request.params.id)
  );
  return new Response(null, { status: 204 });
}
