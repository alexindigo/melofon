import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fail } from '#melofon/errors.ts';

export default async function deleteEpisodeDownload(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  if (!await context.app.podcasts.deleteEpisode(request.params.id)) {
    fail(404, 'not_found', 'Episode not found');
  }
  return new Response(null, { status: 204 });
}
