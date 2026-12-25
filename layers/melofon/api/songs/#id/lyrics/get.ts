import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery, requireSong } from '#melofon/browse.ts';
import { lyricsPayload } from '#melofon/lyrics.ts';

export default async function (request: HatRequest, context: HatContext) {
  browseQuery(request);
  await requireSong(context, request.params.id);
  const lyrics = await context.app.library.lyricsBySongId(request.params.id);
  // Local sources are read live, independently of the indexed catalog revision.
  return Response.json(
    { lyrics: lyrics.map(lyricsPayload) } satisfies SentResponse<
      'GET /songs/{id}/lyrics'
    >,
    {
      headers: { 'Cache-Control': 'private, no-store' },
    },
  );
}
