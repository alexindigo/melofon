import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { onePage } from '#melofon/list.ts';
import { hatsPayload } from '#melofon/admin-payloads.ts';
export default async function (_request: HatRequest, context: HatContext) {
  const result = await core(() => context.app.hats.list(context.state.user.id));
  return {
    ...hatsPayload(result),
    ...onePage(result.hats),
  } satisfies SentResponse<'GET /admin/hats'>;
}
