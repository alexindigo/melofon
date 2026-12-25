import type { HatContext, HatRequest } from '#melofon/types.ts';
import {
  browsePageQuery,
  indexPayload,
  songBatchIds,
} from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { catalogResponse } from '#melofon/cache.ts';
import { core } from '#melofon/errors.ts';

async function batch(request: HatRequest, context: HatContext, ids: string[]) {
  const unique = [...new Set(ids)];
  const { rows, revision } = await context.app.library.songsSnapshot(unique);
  const payload = browseArtwork(context, { songs: rows }).song;
  const byId = new Map(
    await Promise.all(
      rows.map(async (row) => [row.id, await payload(row)] as const),
    ),
  );
  return catalogResponse<'GET /songs'>(request, revision, [
    'songs-batch',
    1,
    ids,
  ], {
    songs: ids.flatMap((id) => {
      const song = byId.get(id);
      return song === undefined ? [] : [song];
    }),
    missingIds: unique.filter((id) => !byId.has(id)),
  }, context);
}

export default async function (request: HatRequest, context: HatContext) {
  const ids = await songBatchIds(request, context);
  if (ids !== undefined) return batch(request, context, ids);
  const query = await browsePageQuery(request, context);
  const page = await core(() => context.app.library.songsPage(query));
  return catalogResponse<'GET /songs'>(request, page.revision, [
    'songs',
    1,
    query,
  ], {
    songs: await Promise.all(
      page.rows.map(browseArtwork(context, { songs: page.rows }).song),
    ),
    total: page.total,
    offset: query.offset,
    limit: query.limit,
    ...indexPayload(page.index, query.ignoredArticles),
  }, context);
}
