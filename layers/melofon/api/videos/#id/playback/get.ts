import type { HatContext, HatRequest } from '#melofon/types.ts';
import { videoPlayback } from '#melofon/video.ts';

export default function (request: HatRequest, context: HatContext) {
  return videoPlayback<'GET /videos/{id}/playback'>(request, context);
}
