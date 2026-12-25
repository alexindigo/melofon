import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { fail } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request, []);
  const row = await context.app.playlists.summary(
    context.state.user.username,
    request.params.id,
  );
  if (!row) fail(404, 'not_found', 'Playlist not found');
  return Response.json(
    {
      playlist: await browseArtwork(context).playlist(row),
    } satisfies SentResponse<'GET /playlists/{id}'>,
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
