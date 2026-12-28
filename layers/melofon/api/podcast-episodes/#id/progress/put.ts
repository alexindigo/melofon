import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fail, invalidField } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';

export function podcastProgressInput(body: Record<string, unknown>) {
  if (Object.keys(body).length !== 1) {
    invalidField('progress', 'Supply exactly one of positionMs and isPlayed');
  }
  if ('positionMs' in body) {
    const positionMs = body.positionMs;
    if (
      typeof positionMs !== 'number' || !Number.isSafeInteger(positionMs) ||
      positionMs < 0
    ) {
      invalidField(
        'positionMs',
        'positionMs must be a safe nonnegative integer',
      );
    }
    return { positionMs };
  }
  const isPlayed = body.isPlayed;
  if (typeof isPlayed !== 'boolean') {
    invalidField('isPlayed', 'isPlayed must be a boolean');
  }
  return { isPlayed };
}

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const patch = podcastProgressInput(
    fields(context, ['positionMs', 'isPlayed']),
  );
  const progress = await context.app.podcastProgress.patch(
    context.state.user.id,
    request.params.id,
    patch,
  );
  if (!progress) fail(404, 'not_found', 'Episode not found');
  return { progress } satisfies SentResponse<
    'PUT /podcast-episodes/{id}/progress'
  >;
}
