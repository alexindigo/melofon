import type { HatContext, HatRequest } from '#melofon/types.ts';
import { listPageQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { catalogResponse } from '#melofon/cache.ts';
import { fail } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  const query = await listPageQuery(request, context);
  const page = await context.app.podcasts.episodePage(request.params.id, query);
  if (!page) fail(404, 'not_found', 'Podcast not found');
  return catalogResponse<'GET /podcasts/{id}/episodes'>(request, '', [
    'podcast-episodes',
    2,
    request.params.id,
    query,
    context.state.user.id,
  ], {
    episodes: await Promise.all(
      page.rows.map(browseArtwork(context, { episodes: page.rows }).episode),
    ),
    ...query,
    total: page.total,
  }, context);
}
