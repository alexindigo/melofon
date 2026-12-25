import { refreshPodcasts } from '#melofon/podcast-writes.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export const allowEmptyJsonBody = true;

export default function (request: HatRequest, context: HatContext) {
  return refreshPodcasts<'POST /podcasts/{id}/refresh'>(request, context);
}
