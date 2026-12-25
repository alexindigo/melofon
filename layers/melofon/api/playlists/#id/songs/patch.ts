import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import {
  playlistId,
  playlistResponse,
  playlistSongIds,
} from '#melofon/playlists.ts';
import { expectedVersion } from '#melofon/write-version.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const id = playlistId(request);
  const body = fields(context, ['songIds', 'expectedVersion']);
  const result = await core(() =>
    context.app.playlists.setTracks(
      context.state.user.username,
      id,
      playlistSongIds(body.songIds),
      undefined,
      'ownerOrAdmin',
      expectedVersion(body.expectedVersion),
    )
  );
  return playlistResponse<'PATCH /playlists/{id}/songs'>(context, result);
}
