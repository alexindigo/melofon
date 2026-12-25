import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { serverPayload } from '#melofon/admin-payloads.ts';
import { songBatchLimit } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
export default function (_request: HatRequest, context: HatContext) {
  return core(async () => ({
    server: {
      ...serverPayload(await context.app.server.get(context.state.user.id)),
      songsBatchMaxIds: await songBatchLimit(context),
    },
  } satisfies SentResponse<'GET /server'>));
}
