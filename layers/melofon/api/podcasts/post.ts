import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { core } from '#melofon/errors.ts';
import { fields, text } from '#melofon/input.ts';

export default async function createPodcast(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const feedUrl = text(fields(context, ['feedUrl']), 'feedUrl');
  const row = await core(() => context.app.podcasts.addChannel(feedUrl));
  const podcast = await browseArtwork(context).podcast(row);
  return Response.json({ podcast } satisfies SentResponse<'POST /podcasts'>, {
    status: 201,
  });
}
