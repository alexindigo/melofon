import { changePersonal } from '#melofon/personal.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default function (request: HatRequest, context: HatContext) {
  return changePersonal<'PUT /songs/{id}/rating'>(
    request,
    context,
    'song',
    'rating',
  );
}
