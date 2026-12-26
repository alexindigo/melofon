import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, fail } from '#melofon/errors.ts';
import { streamOptions } from '#melofon/stream.ts';

export default async function streamEpisode(
  request: HatRequest,
  context: HatContext,
) {
  const options = streamOptions(request);
  const episode = await context.app.podcasts.episode(request.params.id);
  if (!episode) fail(404, 'not_found', 'Episode not found');
  const file = episode.streamId === undefined
    ? null
    : await context.app.podcasts.fileSource(episode.streamId);
  if (!file) {
    fail(409, 'episode_not_downloaded', 'Episode has no downloaded copy');
  }
  // The stream service owns the file's lease from here, on every outcome.
  return core(() =>
    context.app.stream.session(
      request._raw,
      file,
      context.state.user.id,
      context.state.sessionId,
      options,
    )
  );
}
