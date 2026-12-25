import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import {
  playlistFields,
  playlistId,
  playlistResponse,
} from '#melofon/playlists.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const id = playlistId(request);
  const result = await core(() =>
    context.app.playlists.update(
      context.state.user.username,
      id,
      playlistFields(context),
      'ownerOrAdmin',
    )
  );
  return playlistResponse<'PATCH /playlists/{id}'>(context, result);
}
