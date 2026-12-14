// layers/owntone/api/library/playlists/get.ts — GET /api/library/playlists.
// Melofon playlists are per-user; OwnTone's are global — the hat reads the
// selected account's list. Unset means empty paging.
import {
  createPlaylistScope,
  paged,
  pagingParams,
  playlistPayloads,
} from '#owntone/payloads.ts';
import type { HatContext, HatRequest } from '#owntone/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  const paging = pagingParams(request.query);
  if (paging instanceof Response) return paging;
  const scope = await createPlaylistScope(context.app);
  return paged(
    await playlistPayloads(context.app, scope.rows, scope),
    paging.offset,
    paging.limit,
  );
};
