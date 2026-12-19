import { browseQuery } from '#melofon/browse.ts';
import { shareForbidden, shareNotFound } from '#melofon/shares.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';

export default async function deleteShare(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const result = await context.app.shares.delete(
    context.state.user.username,
    request.params.id,
    { asAdmin: isEffectiveAdmin(context) },
  );
  if (result === 'forbidden') shareForbidden();
  if (!result) shareNotFound();
  return new Response(null, { status: 204 });
}
