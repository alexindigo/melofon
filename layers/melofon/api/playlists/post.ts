import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import {
  playlistFields,
  playlistResponse,
  playlistSongIds,
} from '#melofon/playlists.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const metadata = playlistFields(context, true);
  const { songIds } = context.state.json;
  const ids = songIds === undefined ? [] : playlistSongIds(songIds);
  const result = await context.app.playlists.create(
    context.state.user.username,
    metadata.name!,
    ids,
    metadata.public,
    metadata.comment,
  );
  return playlistResponse<'POST /playlists'>(context, result, 201);
}
