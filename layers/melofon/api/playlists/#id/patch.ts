import type { HatContext, HatRequest } from '#melofon/types.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
import { browseQuery } from '#melofon/browse.ts';
import {
  playlistFields,
  playlistId,
  playlistResponse,
} from '#melofon/playlists.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const id = playlistId(request);
  const result = await context.app.playlists.update(
    context.state.user.username,
    id,
    playlistFields(context),
    'ownerOrAdmin',
    { asAdmin: isEffectiveAdmin(context) },
  );
  return playlistResponse(context, result);
}
