import type { HatContext, HatRequest, StationResult } from './types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import type { RoutesSending } from '#protocol/responses.ts';
import type { RadioStation } from '#protocol/types.ts';
import { browseArtwork } from './browse-payloads.ts';
import { fail, invalidField } from './errors.ts';

export function radioStationId(request: HatRequest): string {
  const id = request.params.id;
  if (!id || id.includes('\0')) fail(404, 'not_found', 'Station not found');
  return id;
}

type StationAnswer = { radioStation: Sent<RadioStation> };

export async function radioStationResponse<
  _Route extends RoutesSending<StationAnswer>,
>(
  context: HatContext,
  result: StationResult | null,
  status = 200,
) {
  if (result === null) fail(404, 'not_found', 'Station not found');
  if ('invalid' in result) invalidField(result.field, result.invalid);
  const radioStation = await browseArtwork(context).station(result);
  return Response.json({ radioStation } satisfies StationAnswer, { status });
}
