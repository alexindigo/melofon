import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { requireSession } from '#melofon/auth.ts';
import { cookie } from '#melofon/payloads.ts';
export default async function (request: HatRequest, context: HatContext) {
  const sessionId = requireSession(context);
  await core(() =>
    context.app.sessions.revokeOwn(context.state.user.id, request.params.id)
  );
  return new Response(null, {
    status: 204,
    headers: request.params.id === sessionId
      ? { 'Set-Cookie': await cookie(request, context) }
      : {},
  });
}
