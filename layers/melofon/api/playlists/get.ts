import type { HatContext, HatRequest } from '#melofon/types.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
import { listPageQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { fail } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  const query = await listPageQuery(request, context);
  const page = await context.app.playlists.page(
    context.state.user.username,
    query,
    { asAdmin: isEffectiveAdmin(context) },
  );
  if (!page) fail(404, 'not_found', 'Playlists not found');
  return Response.json({
    playlists: await Promise.all(
      page.rows.map(browseArtwork(context).playlist),
    ),
    ...query,
    total: page.total,
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}
