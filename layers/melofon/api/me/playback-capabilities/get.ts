import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { requireSession } from '#melofon/auth.ts';
import { capabilitiesPayload } from '#melofon/playback-capabilities.ts';

export default async function (_request: HatRequest, context: HatContext) {
  const sessionId = requireSession(context);
  return {
    capabilities: capabilitiesPayload(
      await core(() =>
        context.app.sessions.playbackCapabilities(
          context.state.user.id,
          sessionId,
        )
      ),
    ),
  };
}
