// layers/owntone/api/library/albums/#id/tracks/get.ts — GET
// /api/library/albums/<id>/tracks: { items, total, offset, limit }.
import {
  badRequest,
  findAlbumWithSongsByWire,
  notFound,
  pagingParams,
  projectPage,
  trackPayloads,
} from '#owntone/payloads.ts';
import type { HatContext, HatRequest } from '#owntone/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  if (!/^\d+$/.test(request.params.id)) return badRequest();
  const got = await findAlbumWithSongsByWire(context.app, request.params.id);
  if (got === null) return notFound();
  const paging = pagingParams(request.query);
  if (paging instanceof Response) return paging;
  return projectPage(
    got.songs,
    paging,
    (rows) => trackPayloads(context.app, rows, got.album),
  );
};
