import type { HatContext, HatRequest } from '#melofon/types.ts';
import { userPayload } from '#melofon/payloads.ts';
import { core } from '#melofon/errors.ts';
import { requireSession } from '#melofon/auth.ts';
import { fields, text } from '#melofon/input.ts';
export default function (request: HatRequest, context: HatContext) {
  requireSession(context);
  const body = fields(context, ['new']);
  const caller = context.state.user.id;
  const target = request.params.id;
  return core(
    async () => {
      await context.app.users.setPassword(caller, target, {
        new: text(body, 'new'),
      });
      return { user: userPayload(await context.app.users.get(caller, target)) };
    },
    'forbidden',
  );
}
