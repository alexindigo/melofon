import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { userPayload } from '#melofon/payloads.ts';
export default function (request: HatRequest, context: HatContext) {
  return core(async () => ({
    user: userPayload(
      await context.app.users.get(context.state.user.id, request.params.id),
    ),
  } satisfies SentResponse<'GET /admin/users/{id}'>));
}
