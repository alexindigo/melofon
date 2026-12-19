import { ok } from '#opensubsonic/envelope.ts';
import { credentialAccess } from '#opensubsonic/scopes.ts';
import { requireSharing, shareOf } from '#opensubsonic/shares.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  const denied = await requireSharing(context);
  if (denied) return denied;
  const rows = await context.app.shares.list(
    context.state.user!.username,
    credentialAccess(context.state.effectiveLevel),
  );
  return ok(context, {
    shares: {
      share: await Promise.all(
        rows.map((row) => shareOf(request, context, row)),
      ),
    },
  });
};
