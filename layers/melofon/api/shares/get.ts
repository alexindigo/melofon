import type { SentResponse } from '#protocol/responses.ts';
import { browseQuery, offsetLimit } from '#melofon/browse.ts';
import { shareLinkBase, shareOf } from '#melofon/shares.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default async function listShares(
  request: HatRequest,
  context: HatContext,
) {
  const params = browseQuery(request, ['offset', 'limit']);
  const page = await offsetLimit(params, context);
  const { rows, total } = await context.app.shares.page(
    context.state.user.username,
    page,
  );
  const linkBase = await shareLinkBase(request, context);
  return Response.json(
    {
      shares: rows.map((row) => shareOf(row, linkBase)),
      ...page,
      total,
    } satisfies SentResponse<'GET /shares'>,
  );
}
