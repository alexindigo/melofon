import type { SentResponse } from '#protocol/responses.ts';
import { bookmarkInput, bookmarkPayloads } from '#melofon/bookmarks.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fail } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const { positionMs, comment } = bookmarkInput(fields(context, [
    'positionMs',
    'comment',
  ]));
  const row = await context.app.bookmarks.setForUser(
    context.state.user.id,
    request.params.songId,
    positionMs,
    comment,
  );
  if (row === null) fail(404, 'not_found', 'Song not found');
  const [bookmark] = await bookmarkPayloads(context, [row]);
  return { bookmark } satisfies SentResponse<'PUT /me/bookmarks/{songId}'>;
}
