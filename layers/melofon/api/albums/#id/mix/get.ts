import type { HatContext, HatRequest } from '#melofon/types.ts';
import { mixResponse } from '#melofon/mix.ts';

export default function (request: HatRequest, context: HatContext) {
  return mixResponse<'GET /albums/{id}/mix'>(request, context, 'album');
}
