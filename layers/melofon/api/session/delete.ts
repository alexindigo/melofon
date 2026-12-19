import type { HatContext, HatRequest } from '#melofon/types.ts';
import auth, { requireSession } from '#melofon/auth.ts';
import { core } from '#melofon/errors.ts';
import { cookie } from '#melofon/payloads.ts';

export default async function (request: HatRequest, context: HatContext) {
  // This folder alone mixes public POST and protected DELETE.
  await auth(request, context);
  const sessionId = requireSession(context);
  await core(() =>
    context.app.sessions.revoke(context.state.user.id, sessionId)
  );
  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'private, no-store',
      'Set-Cookie': await cookie(request, context),
    },
  });
}
