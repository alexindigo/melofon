import { changePersonal } from '#melofon/personal.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default function (request: HatRequest, context: HatContext) {
  return changePersonal<'PUT /albums/{id}/rating'>(
    request,
    context,
    'album',
    'rating',
  );
}
