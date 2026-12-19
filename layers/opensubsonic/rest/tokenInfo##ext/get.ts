import { fail, ok } from '#opensubsonic/envelope.ts';
import { INVALID_API_KEY } from '#opensubsonic/scopes.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

export default function tokenInfo(_request: HatRequest, context: HatContext) {
  if (!context.state.apiKey) return fail(context, 44, INVALID_API_KEY);
  return ok(context, { tokenInfo: { username: context.state.user!.username } });
}
