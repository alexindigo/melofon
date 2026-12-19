import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { requireSession } from '#melofon/auth.ts';
import { cookie } from '#melofon/payloads.ts';
export default async function (request: HatRequest, context: HatContext) {
  requireSession(context);
  await core(() =>
    context.app.users.get(context.state.user.id, request.params.id)
  );
  await core(() =>
    context.app.sessions.revokeAll(context.state.user.id, request.params.id)
  );
  return new Response(null, {
    status: 204,
    headers: request.params.id === context.state.user.id
      ? { 'Set-Cookie': await cookie(request, context) }
      : {},
  });
}
