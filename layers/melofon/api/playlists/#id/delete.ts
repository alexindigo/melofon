import type { HatContext, HatRequest } from '#melofon/types.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
import { browseQuery } from '#melofon/browse.ts';
import { playlistId, requirePlaylist } from '#melofon/playlists.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  requirePlaylist(
    await context.app.playlists.delete(
      context.state.user.username,
      playlistId(request),
      { asAdmin: isEffectiveAdmin(context) },
    ),
  );
  return new Response(null, {
    status: 204,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
