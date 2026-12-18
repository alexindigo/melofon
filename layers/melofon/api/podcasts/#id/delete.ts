import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fail } from '#melofon/errors.ts';

export default async function deletePodcast(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  if (!await context.app.podcasts.deleteChannel(request.params.id)) {
    fail(404, 'not_found', 'Podcast not found');
  }
  return new Response(null, { status: 204 });
}
