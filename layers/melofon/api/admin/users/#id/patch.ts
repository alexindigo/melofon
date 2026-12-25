import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { userPayload } from '#melofon/payloads.ts';
import { fields, nullableText, role, username } from '#melofon/input.ts';
export default function (request: HatRequest, context: HatContext) {
  const body = fields(context, ['username', 'displayName', 'email', 'role']);
  return core(async () => ({
    user: userPayload(
      await context.app.users.update(
        context.state.user.id,
        request.params.id,
        {
          username: body.username === undefined ? undefined : username(body),
          displayName: nullableText(body, 'displayName'),
          email: nullableText(body, 'email'),
          role: role(body),
        },
      ),
    ),
  } satisfies SentResponse<'PATCH /admin/users/{id}'>));
}
