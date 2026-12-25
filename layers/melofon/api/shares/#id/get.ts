import type { SentResponse } from '#protocol/responses.ts';
import { browseQuery } from '#melofon/browse.ts';
import { shareLinkBase, shareNotFound, shareOf } from '#melofon/shares.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default async function getShare(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const row = await context.app.shares.get(
    context.state.user.username,
    request.params.id,
  );
  if (!row) shareNotFound();
  return Response.json(
    {
      share: shareOf(row, await shareLinkBase(request, context)),
    } satisfies SentResponse<'GET /shares/{id}'>,
  );
}
