import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import {
  capabilitiesInput,
  capabilitiesPayload,
} from '#melofon/playback-capabilities.ts';

export default async function (_request: HatRequest, context: HatContext) {
  const maxBytes = Number(
    await context.app.state.getTyped('stream.capabilitiesMaxBytes'),
  );
  const input = capabilitiesInput(context.state.json, maxBytes);
  return {
    capabilities: capabilitiesPayload(
      await core(() =>
        context.app.sessions.replacePlaybackCapabilities(
          context.state.user.id,
          context.state.sessionId,
          input,
        )
      ),
    ),
  } satisfies SentResponse<'PUT /me/playback-capabilities'>;
}
