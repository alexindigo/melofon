import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fields } from '#melofon/input.ts';

export const allowEmptyJsonBody = true;
export default async function stopMoves(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  fields(context, []);
  return {
    stoppedCount: await context.app.tidyFiles.stop(),
  } satisfies SentResponse<'POST /admin/moves/stop'>;
}
