import type { HatContext, HatRequest } from '#melofon/types.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
import { browseQuery } from '#melofon/browse.ts';
import {
  playlistId,
  playlistM3u,
  requirePlaylist,
} from '#melofon/playlists.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const { trackIds } = requirePlaylist(
    await context.app.playlists.get(
      context.state.user.username,
      playlistId(request),
      { asAdmin: isEffectiveAdmin(context) },
    ),
  );
  const base = await context.app.publicAddress.full(request._raw, '');
  return new Response(playlistM3u(trackIds, base), {
    headers: {
      'Content-Type': 'audio/x-mpegurl; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  });
}
