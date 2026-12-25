import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { catalogResponse } from '#melofon/cache.ts';
import { onePage } from '#melofon/list.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request, []);
  const podcasts = await Promise.all(
    (await context.app.podcasts.channels()).map(browseArtwork(context).podcast),
  );
  return catalogResponse<'GET /podcasts'>(request, '', ['podcasts', 2], {
    podcasts,
    ...onePage(podcasts),
  });
}
