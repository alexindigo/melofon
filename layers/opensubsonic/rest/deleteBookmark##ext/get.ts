// layers/opensubsonic/rest/deleteBookmark/get.ts — GET /rest/deleteBookmark.
// Unknown ids are ok, not 404: delete is idempotent (don't-die).
import { notFound, ok } from '#opensubsonic/envelope.ts';
import {
  appEpisodeId,
  episodePerson,
  resolveEpisode,
} from '#opensubsonic/podcasts.ts';
import { requiredParam } from '#opensubsonic/params.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

export default async (_request: HatRequest, context: HatContext) => {
  const id = requiredParam(context, 'id');
  if (id instanceof Response) return id;
  if (appEpisodeId(id)) {
    const episode = await resolveEpisode(context, id);
    if (!episode) return notFound(context);
    await context.app.podcastProgress.markPlayed(
      await episodePerson(context),
      episode.id,
    );
    return ok(context, {});
  }
  await context.app.bookmarks.remove(context.state.user!.username, id);
  return ok(context, {});
};
