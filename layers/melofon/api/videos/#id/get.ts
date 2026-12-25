import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseLibrary, browseQuery } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';
import { catalogResponse } from '#melofon/cache.ts';
import { core, fail } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  const folderId = browseLibrary(browseQuery(request, ['libraryId']));
  const snapshot = await core(() =>
    context.app.library.getVideoSnapshot(request.params.id, folderId)
  );
  if (snapshot.detail === null) fail(404, 'not_found', 'Video not found');
  return catalogResponse<'GET /videos/{id}'>(
    request,
    snapshot.revision,
    ['video', 1, request.params.id, folderId],
    {
      video: await browseArtwork(context, { songs: [snapshot.detail.song] })
        .video(
          snapshot.detail.song,
          snapshot.detail.details,
        ),
    },
    context,
  );
}
