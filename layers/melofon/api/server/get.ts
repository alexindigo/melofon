import type { HatContext, HatRequest } from '#melofon/types.ts';
import { serverPayload } from '#melofon/admin-payloads.ts';
import { core } from '#melofon/errors.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
export default function (_request: HatRequest, context: HatContext) {
  return core(async () => ({
    server: serverPayload(
      await context.app.server.get(context.state.user.id, {
        admin: isEffectiveAdmin(context),
      }),
    ),
  }));
}
