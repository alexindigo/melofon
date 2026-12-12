import type { HatContext, HatRequest } from '#melofon/types.ts';
import { withApiIdentity } from '#melofon/discovery.ts';
import { core } from '#melofon/errors.ts';
import { instantMs } from '#melofon/time.ts';
export default function (_request: HatRequest, context: HatContext) {
  return core(async () => {
    const { startedAt, ...server } = await context.app.server.get(
      context.state.user.id,
    );
    return {
      server: withApiIdentity({ ...server, startedAtMs: instantMs(startedAt) }),
    };
  });
}
