import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { userPayload } from '#melofon/payloads.ts';
import { core } from '#melofon/errors.ts';
import { fields, text } from '#melofon/input.ts';
export default function (request: HatRequest, context: HatContext) {
  const body = fields(context, ['new']);
  const caller = context.state.user.id;
  const target = request.params.id;
  return core(
    async () => {
      await context.app.users.setPassword(caller, target, {
        new: text(body, 'new'),
      });
      return {
        user: userPayload(await context.app.users.get(caller, target)),
      } satisfies SentResponse<'PUT /admin/users/{id}/password'>;
    },
    'forbidden',
  );
}
