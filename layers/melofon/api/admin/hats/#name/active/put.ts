import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { hatPayload } from '#melofon/admin-payloads.ts';
export default function (request: HatRequest, context: HatContext) {
  const { isActive } = fields(context, ['isActive']);
  if (typeof isActive !== 'boolean') {
    invalidField('isActive', 'isActive must be a boolean');
  }
  return core(async () => ({
    hat: hatPayload(
      await (isActive
        ? context.app.hats.activate(context.state.user.id, request.params.name)
        : context.app.hats.deactivate(
          context.state.user.id,
          request.params.name,
        )),
    ),
  } satisfies SentResponse<'PUT /admin/hats/{name}/active'>));
}
