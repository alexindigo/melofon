// layers/owntone/api/library/playlists/#id/tracks/get.ts — GET
// /api/library/playlists/<id>/tracks (paged track objects, playlist order).
import {
  actingAccountId,
  badRequest,
  findPlaylistByWire,
  notFound,
  pagingParams,
  projectPage,
  trackPayloads,
} from '#owntone/payloads.ts';
import type { HatContext, HatRequest, SongRow } from '#owntone/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  if (!/^\d+$/.test(request.params.id)) return badRequest();
  const userId = await actingAccountId(context.app);
  const full = await findPlaylistByWire(context.app, request.params.id, userId);
  if (full === null) return notFound();
  const paging = pagingParams(request.query);
  if (paging instanceof Response) return paging;
  const songs = (
    await Promise.all(
      full.trackIds.map((id) => context.app.library.getSong(id)),
    )
  ).filter((s): s is SongRow => s !== null);
  return projectPage(songs, paging, (rows) => trackPayloads(context.app, rows));
};
