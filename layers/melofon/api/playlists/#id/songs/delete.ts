import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import {
  playlistId,
  playlistIndexes,
  requirePlaylist,
} from '#melofon/playlists.ts';
import { queryExpectedVersion } from '#melofon/write-version.ts';

export default async function (request: HatRequest, context: HatContext) {
  const id = playlistId(request);
  const params = browseQuery(request, ['indexes', 'expectedVersion']);
  const removeAtPositions = playlistIndexes(params);
  const expectedVersion = queryExpectedVersion(params);
  requirePlaylist(
    await core(() =>
      context.app.playlists.update(
        context.state.user.username,
        id,
        { removeAtPositions, expectedVersion },
        'ownerOrAdmin',
      )
    ),
  );
  return new Response(null, {
    status: 204,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
