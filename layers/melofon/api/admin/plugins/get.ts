import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { onePage } from '#melofon/list.ts';
import { pluginPayload } from '#melofon/admin-payloads.ts';
export default async function (_request: HatRequest, context: HatContext) {
  const result = await core(() =>
    context.app.plugins.list(context.state.user.id)
  );
  return {
    plugins: result.plugins.map(pluginPayload),
    ...onePage(result.plugins),
  } satisfies SentResponse<'GET /admin/plugins'>;
}
