import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { listPageQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { fail } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  const query = await listPageQuery(request, context);
  const page = await context.app.playlists.songPage(
    context.state.user.username,
    request.params.id,
    query,
  );
  if (!page) fail(404, 'not_found', 'Playlist not found');
  return Response.json(
    {
      songs: await Promise.all(
        page.rows.map(browseArtwork(context, { songs: page.rows }).song),
      ),
      ...query,
      total: page.total,
      version: page.version,
    } satisfies SentResponse<'GET /playlists/{id}/songs'>,
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
