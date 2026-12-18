import json from '#melofon/json.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export { disableStreaming } from '#melofon/json.ts';

export default function stationJson(request: HatRequest, context: HatContext) {
  // Station artwork still takes raw image bytes on PUT.
  if (request.method === 'POST' || request.method === 'PATCH') {
    return json(request, context);
  }
}
