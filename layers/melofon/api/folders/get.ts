import type { HatContext, HatRequest } from '#melofon/types.ts';
import { folderPageQuery } from '#melofon/browse.ts';
import { browseArtwork, folderSummary } from '#melofon/browse-payloads.ts';
import { catalogResponse } from '#melofon/cache.ts';
import { core } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  const query = await folderPageQuery(request, context);
  const pages = await core(() => context.app.folders.browse(query));
  return catalogResponse<'GET /folders'>(request, pages.revision, [
    'folders',
    1,
    query,
  ], {
    folder: pages.folder === null ? null : folderSummary(pages.folder),
    folders: {
      folders: pages.folders.rows.map(folderSummary),
      total: pages.folders.total,
      ...query.folders,
    },
    songs: {
      songs: await Promise.all(
        pages.songs.rows.map(
          browseArtwork(context, { songs: pages.songs.rows }).song,
        ),
      ),
      total: pages.songs.total,
      ...query.songs,
    },
  }, context);
}
