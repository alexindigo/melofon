import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { capabilitiesPayload } from '#melofon/playback-capabilities.ts';

export default async function (_request: HatRequest, context: HatContext) {
  return {
    capabilities: capabilitiesPayload(
      await core(() =>
        context.app.sessions.playbackCapabilities(
          context.state.user.id,
          context.state.sessionId,
        )
      ),
    ),
  } satisfies SentResponse<'GET /me/playback-capabilities'>;
}
