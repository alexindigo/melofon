// layers/owntone/api/player/pause/put.ts — PUT /api/player/pause (playback command).
import { noContent, sourceFrom } from '#owntone/payloads.ts';
import type { HatContext, HatRequest } from '#owntone/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  await context.app.playback.pause(sourceFrom(request));
  return noContent();
};
