import type { HatContext, HatRequest } from './types.ts';
import { browseQuery } from './browse.ts';
import { fail } from './errors.ts';
import { fields } from './input.ts';

export async function refreshPodcasts(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  fields(context, []);
  if (!await context.app.podcasts.requestRefresh(request.params.id)) {
    fail(404, 'not_found', 'Podcast not found');
  }
  return Response.json({ accepted: true }, { status: 202 });
}
