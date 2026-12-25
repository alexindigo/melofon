import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import {
  pluginChangeInput,
  pluginDetailPayload,
} from '#melofon/admin-payloads.ts';
export default function (request: HatRequest, context: HatContext) {
  const body = fields(context, ['isEnabled', 'hosts', 'settings', 'revisions']);
  return core(async () => ({
    plugin: pluginDetailPayload(
      await context.app.plugins.change(
        context.state.user.id,
        request.params.id,
        pluginChangeInput(body),
      ),
    ),
  } satisfies SentResponse<'PATCH /admin/plugins/{id}'>));
}
