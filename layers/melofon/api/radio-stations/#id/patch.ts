import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fields, nullableText, optionalText } from '#melofon/input.ts';
import {
  radioStationId,
  radioStationResponse,
} from '#melofon/radio-stations.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const id = radioStationId(request);
  const body = fields(context, ['name', 'streamUrl', 'homePageUrl']);
  const result = await context.app.radio.patch(id, {
    name: optionalText(body, 'name'),
    streamUrl: optionalText(body, 'streamUrl'),
    homePageUrl: nullableText(body, 'homePageUrl'),
  });
  return radioStationResponse<'PATCH /radio-stations/{id}'>(context, result);
}
