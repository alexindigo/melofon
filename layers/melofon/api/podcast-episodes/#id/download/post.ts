import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { fail } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';

export const allowEmptyJsonBody = true;

export default async function downloadEpisode(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  fields(context, []);
  const row = await context.app.podcasts.download(request.params.id);
  if (!row) fail(404, 'not_found', 'Episode not found');
  const episode = await browseArtwork(context).episode(row);
  return Response.json(
    { episode } satisfies SentResponse<'POST /podcast-episodes/{id}/download'>,
    { status: 202 },
  );
}
