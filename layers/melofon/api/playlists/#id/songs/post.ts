import type { HatContext, HatRequest } from '#melofon/types.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fields, optionalBoolean } from '#melofon/input.ts';
import {
  playlistId,
  playlistResponse,
  playlistSongIds,
} from '#melofon/playlists.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const id = playlistId(request);
  const body = fields(context, ['songIds', 'replace']);
  const trackIds = playlistSongIds(body.songIds);
  const replace = optionalBoolean(body, 'replace');
  const username = context.state.user.username;
  const playlists = context.app.playlists;
  const access = { asAdmin: isEffectiveAdmin(context) };
  const result = replace
    ? await playlists.setTracks(
      username,
      id,
      trackIds,
      undefined,
      'ownerOrAdmin',
      access,
    )
    : await playlists.update(
      username,
      id,
      { addTrackIds: trackIds },
      'ownerOrAdmin',
      access,
    );
  return playlistResponse(context, result);
}
