import type { HatContext, HatRequest } from '#melofon/types.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fields } from '#melofon/input.ts';
import {
  playlistId,
  playlistResponse,
  playlistSongIds,
} from '#melofon/playlists.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const id = playlistId(request);
  const { songIds } = fields(context, ['songIds']);
  const result = await context.app.playlists.setTracks(
    context.state.user.username,
    id,
    playlistSongIds(songIds),
    undefined,
    'ownerOrAdmin',
    { asAdmin: isEffectiveAdmin(context) },
  );
  return playlistResponse(context, result);
}
