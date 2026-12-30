import type { HatContext, HatRequest } from '#melofon/types.ts';
import { listPageQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { catalogResponse } from '#melofon/cache.ts';

export default async function (request: HatRequest, context: HatContext) {
  const query = await listPageQuery(request, context);
  const page = await context.app.radio.page(query);
  return catalogResponse<'GET /radio-stations'>(request, '', [
    'radio-stations',
    2,
    query,
  ], {
    radioStations: await Promise.all(
      page.rows.map(browseArtwork(context, { stations: page.rows }).station),
    ),
    ...query,
    total: page.total,
  });
}
