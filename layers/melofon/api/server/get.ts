import type { HatContext, HatRequest } from '#melofon/types.ts';
import { withApiIdentity } from '#melofon/discovery.ts';
import { core } from '#melofon/errors.ts';
export default function (_request: HatRequest, context: HatContext) {
  return core(async () => ({
    server: withApiIdentity(
      await context.app.server.get(context.state.user.id),
    ),
  }));
}
