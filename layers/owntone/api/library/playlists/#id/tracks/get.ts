// layers/owntone/api/library/playlists/#id/tracks/get.ts — GET
// /api/library/playlists/<id>/tracks (paged track objects, playlist order).
import {
  badRequest,
  createPlaylistScope,
  findPlaylistByWire,
  notFound,
  paged,
  pagingParams,
  trackPayloads,
} from '#owntone/payloads.ts';
import type { HatContext, HatRequest, SongRow } from '#owntone/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  if (!/^\d+$/.test(request.params.id)) return badRequest();
  const scope = await createPlaylistScope(context.app);
  const full = await findPlaylistByWire(context.app, request.params.id, scope);
  if (full === null) return notFound();
  const paging = pagingParams(request.query);
  if (paging instanceof Response) return paging;
  const songs = (
    await Promise.all(
      full.trackIds.map((id) => context.app.library.getSong(id)),
    )
  ).filter((s): s is SongRow => s !== null);
  const items = await trackPayloads(context.app, songs);
  return paged(items, paging.offset, paging.limit);
};
