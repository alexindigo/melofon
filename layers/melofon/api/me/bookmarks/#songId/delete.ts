import { browseQuery } from '#melofon/browse.ts';
import { fail } from '#melofon/errors.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const removed = await context.app.bookmarks.removeForUser(
    context.state.user.id,
    request.params.songId,
  );
  if (!removed) fail(404, 'not_found', 'Bookmark not found');
  return new Response(null, {
    status: 204,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
