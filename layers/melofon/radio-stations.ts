import type { HatContext, HatRequest, StationResult } from './types.ts';
import { browseArtwork } from './browse-payloads.ts';
import { fail, invalidField } from './errors.ts';

export function radioStationId(request: HatRequest): string {
  const id = request.params.id;
  if (!id || id.includes('\0')) fail(404, 'not_found', 'Station not found');
  return id;
}

export async function radioStationResponse(
  context: HatContext,
  result: StationResult | null,
  status = 200,
) {
  if (result === null) fail(404, 'not_found', 'Station not found');
  if ('invalid' in result) invalidField(result.field, result.invalid);
  const radioStation = await browseArtwork(context).station(result);
  return Response.json({ radioStation }, { status });
}
