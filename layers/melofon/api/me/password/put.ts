import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { fields, text } from '#melofon/input.ts';
import { core } from '#melofon/errors.ts';
import { cookie, userPayload } from '#melofon/payloads.ts';
export default async function (request: HatRequest, context: HatContext) {
  const body = fields(context, ['current', 'new']);
  await core(() =>
    context.app.users.setPassword(
      context.state.user.id,
      context.state.user.id,
      {
        current: text(body, 'current'),
        new: text(body, 'new'),
      },
    )
  );
  // The password change revokes the caller's session. Return the user without
  // a session label rather than representing the revoked session as current.
  return Response.json(
    {
      user: userPayload(context.state.user),
    } satisfies SentResponse<'PUT /me/password'>,
    {
      headers: { 'Set-Cookie': await cookie(request, context) },
    },
  );
}
