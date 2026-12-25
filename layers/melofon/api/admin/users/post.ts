import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { userPayload } from '#melofon/payloads.ts';
import { fields, nullableText, role, text, username } from '#melofon/input.ts';
export default async function (_request: HatRequest, context: HatContext) {
  const body = fields(context, [
    'username',
    'password',
    'role',
    'displayName',
    'email',
  ]);
  const user = await core(() =>
    context.app.users.create(context.state.user.id, {
      username: username(body),
      password: text(body, 'password'),
      role: role(body) ?? 'user',
      displayName: nullableText(body, 'displayName'),
      email: nullableText(body, 'email'),
    })
  );
  return Response.json(
    { user: userPayload(user) } satisfies SentResponse<'POST /admin/users'>,
    { status: 201 },
  );
}
