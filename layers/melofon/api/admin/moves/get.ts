import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';

export default async function readMoves(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const { total, done, waitingFor } = await context.app.tidyFiles.progress();
  return {
    moves: { albumCount: total, doneCount: done, waitingFor },
  } satisfies SentResponse<'GET /admin/moves'>;
}
