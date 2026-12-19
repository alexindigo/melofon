import type { ApiKeyLevel, HatContext, HatRequest } from '#melofon/types.ts';
import { requireSession } from '#melofon/auth.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields, text } from '#melofon/input.ts';

export default async function (request: HatRequest, context: HatContext) {
  requireSession(context);
  browseQuery(request);
  const body = fields(context, ['name', 'level', 'expiresAtMs']);
  // Core validates the scope and expiry before writing any key.
  const created = await core(() =>
    context.app.apiKeys.create(context.state.user.id, {
      name: text(body, 'name'),
      level: body.level as ApiKeyLevel,
      expiresAtMs: body.expiresAtMs as number | null | undefined,
    })
  );
  return Response.json(created, {
    status: 201,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
