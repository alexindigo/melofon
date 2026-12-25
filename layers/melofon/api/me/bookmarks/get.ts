import type { SentResponse } from '#protocol/responses.ts';
import { bookmarkPayloads } from '#melofon/bookmarks.ts';
import { listPageQuery } from '#melofon/browse.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default async function (request: HatRequest, context: HatContext) {
  const pageWindow = await listPageQuery(request, context);
  const { rows, total } = await context.app.bookmarks.page(
    context.state.user.id,
    pageWindow,
  );
  return {
    bookmarks: await bookmarkPayloads(context, rows),
    ...pageWindow,
    total,
  } satisfies SentResponse<'GET /me/bookmarks'>;
}
