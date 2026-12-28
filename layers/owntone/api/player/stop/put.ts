// layers/owntone/api/player/stop/put.ts — PUT /api/player/stop (playback command).
import { noContent, sourceFrom } from '#owntone/payloads.ts';
import type { HatContext, HatRequest } from '#owntone/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  await context.app.playback.stop(sourceFrom(request));
  return noContent();
};
