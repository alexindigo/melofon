// layers/opensubsonic/rest/createBookmark/get.ts — GET /rest/createBookmark.
import { fail, ok } from '#opensubsonic/envelope.ts';
import { requiredParam, safeIntegerParam } from '#opensubsonic/params.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';
import {
  appEpisodeId,
  episodePerson,
  resolveEpisode,
} from '#opensubsonic/podcasts.ts';

export default async (_request: HatRequest, context: HatContext) => {
  const params = context.state.params!;
  const id = requiredParam(context, 'id');
  if (id instanceof Response) return id;
  const rawPosition = params.get('position');
  const position = rawPosition === null ? NaN : Number(rawPosition);
  if (!Number.isFinite(position) || position < 0) {
    return fail(
      context,
      10,
      'position must be a non-negative number',
    );
  }
  if (appEpisodeId(id)) {
    const episode = await resolveEpisode(context, id);
    if (!episode) return fail(context, 70, 'Episode not found');
    const positionMs = safeIntegerParam(rawPosition);
    if (positionMs === null || positionMs < 0) {
      return fail(context, 10, 'Invalid position');
    }
    await context.app.podcastProgress.patch(
      await episodePerson(context),
      episode.id,
      {
        positionMs,
      },
    );
    return ok(context, {});
  }
  await context.app.bookmarks.set(
    context.state.user!.username,
    id,
    position,
    params.get('comment') ?? undefined,
  );
  return ok(context, {});
};
