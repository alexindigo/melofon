import type { HatContext, HatRequest } from './types.ts';
import type { RoutesSending } from '#protocol/responses.ts';
import { browseQuery } from './browse.ts';
import { fail } from './errors.ts';
import { fields } from './input.ts';

type Accepted = { accepted: true };

export async function refreshPodcasts<_Route extends RoutesSending<Accepted>>(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  fields(context, []);
  if (!await context.app.podcasts.requestRefresh(request.params.id)) {
    fail(404, 'not_found', 'Podcast not found');
  }
  return Response.json({ accepted: true } satisfies Accepted, { status: 202 });
}
