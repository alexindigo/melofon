import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { listPageQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { fail } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  const query = await listPageQuery(request, context);
  const page = await context.app.playlists.page(
    context.state.user.username,
    query,
  );
  if (!page) fail(404, 'not_found', 'Playlists not found');
  return Response.json(
    {
      playlists: await Promise.all(
        page.rows.map(
          browseArtwork(context, { playlists: page.rows }).playlist,
        ),
      ),
      ...query,
      total: page.total,
    } satisfies SentResponse<'GET /playlists'>,
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
