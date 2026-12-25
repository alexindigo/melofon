import { changePersonal } from '#melofon/personal.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export const allowEmptyJsonBody = true;

export default function (request: HatRequest, context: HatContext) {
  return changePersonal<'PUT /albums/{id}/star'>(
    request,
    context,
    'album',
    'star',
  );
}
