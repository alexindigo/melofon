import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { catalogResponse } from '#melofon/cache.ts';
import { onePage } from '#melofon/list.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request, []);
  const rows = await context.app.podcasts.channels();
  const podcasts = await Promise.all(
    rows.map(browseArtwork(context, { podcasts: rows }).podcast),
  );
  return catalogResponse<'GET /podcasts'>(request, '', ['podcasts', 2], {
    podcasts,
    ...onePage(podcasts),
  });
}
