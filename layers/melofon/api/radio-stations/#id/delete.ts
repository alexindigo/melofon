import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fail } from '#melofon/errors.ts';
import { radioStationId } from '#melofon/radio-stations.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  if (!await context.app.radio.delete(radioStationId(request))) {
    fail(404, 'not_found', 'Station not found');
  }
  return new Response(null, {
    status: 204,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
