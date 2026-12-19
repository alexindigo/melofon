import type { HatContext, HatRequest } from '#melofon/types.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
import {
  playlistId,
  playlistIndexes,
  requirePlaylist,
} from '#melofon/playlists.ts';

export default async function (request: HatRequest, context: HatContext) {
  const id = playlistId(request);
  requirePlaylist(
    await context.app.playlists.update(
      context.state.user.username,
      id,
      { removeAtPositions: playlistIndexes(request) },
      'ownerOrAdmin',
      { asAdmin: isEffectiveAdmin(context) },
    ),
  );
  return new Response(null, {
    status: 204,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
