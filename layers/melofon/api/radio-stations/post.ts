import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fields, nullableText, text } from '#melofon/input.ts';
import { radioStationResponse } from '#melofon/radio-stations.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const body = fields(context, ['name', 'streamUrl', 'homePageUrl']);
  const result = await context.app.radio.create({
    name: text(body, 'name'),
    streamUrl: text(body, 'streamUrl'),
    homePageUrl: nullableText(body, 'homePageUrl') ?? null,
  });
  return radioStationResponse<'POST /radio-stations'>(context, result, 201);
}
