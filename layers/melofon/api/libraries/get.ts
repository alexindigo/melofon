import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { librarySummary } from '#melofon/browse-payloads.ts';
import { catalogResponse } from '#melofon/cache.ts';
import { onePage } from '#melofon/list.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const snapshot = await context.app.libraries.snapshot();
  const libraries = snapshot.libraries.map(librarySummary);
  return catalogResponse<'GET /libraries'>(request, snapshot.revision, [
    'libraries',
    2,
  ], {
    libraries,
    ...onePage(libraries),
  });
}
