import { changePersonal } from '#melofon/personal.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export const allowEmptyJsonBody = true;

export default function (request: HatRequest, context: HatContext) {
  return changePersonal<'PUT /artists/{id}/star'>(
    request,
    context,
    'artist',
    'star',
  );
}
