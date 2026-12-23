import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fail } from '#melofon/errors.ts';
import { radioStationId } from '#melofon/radio-stations.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const relay = await context.app.radioRelay.open(
    radioStationId(request),
    context.state.user.id,
    context.state.sessionId,
    request._raw.signal,
  );
  if ('error' in relay) {
    switch (relay.error) {
      case 'not_found':
        return fail(404, 'not_found', 'Station not found');
      case 'unauthenticated':
        return fail(401, 'unauthenticated', 'Sign in required');
      case 'too_many_streams':
        return fail(429, 'too_many_streams', 'Too many station streams');
      case 'source_unavailable':
        return fail(502, 'source_unavailable', 'Station audio is unavailable');
    }
  }
  const head = request.method === 'HEAD';
  if (head) await relay.body.cancel();
  return new Response(head ? null : relay.body, {
    headers: {
      'Content-Type': relay.contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'none',
    },
  });
}
