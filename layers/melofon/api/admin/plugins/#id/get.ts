import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { pluginDetailPayload } from '#melofon/admin-payloads.ts';
export default function (request: HatRequest, context: HatContext) {
  return core(async () => ({
    plugin: pluginDetailPayload(
      await context.app.plugins.get(
        context.state.user.id,
        request.params.id,
      ),
    ),
  } satisfies SentResponse<'GET /admin/plugins/{id}'>));
}
