import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { playlistId, requirePlaylist } from '#melofon/playlists.ts';
import { queryExpectedVersion } from '#melofon/write-version.ts';

export default async function (request: HatRequest, context: HatContext) {
  const version = queryExpectedVersion(
    browseQuery(request, ['expectedVersion']),
  );
  requirePlaylist(
    await core(() =>
      context.app.playlists.delete(
        context.state.user.username,
        playlistId(request),
        version,
      )
    ),
  );
  return new Response(null, {
    status: 204,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
