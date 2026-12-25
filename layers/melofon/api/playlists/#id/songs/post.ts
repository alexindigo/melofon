import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields, optionalBoolean } from '#melofon/input.ts';
import {
  playlistId,
  playlistResponse,
  playlistSongIds,
} from '#melofon/playlists.ts';
import { expectedVersion } from '#melofon/write-version.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  const id = playlistId(request);
  const body = fields(context, ['songIds', 'replace', 'expectedVersion']);
  const trackIds = playlistSongIds(body.songIds);
  const replace = optionalBoolean(body, 'replace');
  const version = expectedVersion(body.expectedVersion);
  const username = context.state.user.username;
  const playlists = context.app.playlists;
  const result = await core(() =>
    replace
      ? playlists.setTracks(
        username,
        id,
        trackIds,
        undefined,
        'ownerOrAdmin',
        version,
      )
      : playlists.update(username, id, {
        addTrackIds: trackIds,
        expectedVersion: version,
      }, 'ownerOrAdmin')
  );
  return playlistResponse<'POST /playlists/{id}/songs'>(context, result);
}
