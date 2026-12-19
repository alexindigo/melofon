// layers/opensubsonic/rest/getUser/get.ts — GET /rest/getUser.
// folder is the wire ints of every source (same values as getMusicFolders)
// — every user gets every source until per-user access exists; empty
// sources → empty folder, never a synthetic 0.
import { fail, notFound, ok } from '#opensubsonic/envelope.ts';
import { requiredParam, wireFolders } from '#opensubsonic/params.ts';
import { API_KEY_DENIED, credentialAccess } from '#opensubsonic/scopes.ts';
import { userOf } from '#opensubsonic/users.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

export default async (_request: HatRequest, context: HatContext) => {
  const username = requiredParam(context, 'username');
  if (username instanceof Response) return username;
  const caller = context.state.user!.username;
  const { asAdmin } = credentialAccess(context.state.effectiveLevel);
  if (username !== caller && !asAdmin) return fail(context, 50, API_KEY_DENIED);
  const user = await context.app.user.get(caller, username);
  if (user === 'forbidden') {
    return fail(context, 50, 'User is not authorized for the given operation');
  }
  if (user === null) return notFound(context);
  const folders = await wireFolders(context.app);
  return ok(context, {
    user: userOf(
      asAdmin ? user : { ...user, role: 'user' },
      folders.map((f) => f.wireId),
      await context.app.shares.enabled(),
    ),
  });
};
