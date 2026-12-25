import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest, SongRow } from '#melofon/types.ts';
import { artistReferenceQuery } from '#melofon/artist-reference.ts';
import { matchesLibrary } from '#melofon/browse.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';

export default async function (request: HatRequest, context: HatContext) {
  const { artist, folderId, limit } = await artistReferenceQuery(
    request,
    context,
  );
  const ids = artist.kind === 'artist'
    ? await context.app.reference.topTracks(
      artist.id!,
      limit,
      context.state.user.username,
      folderId,
    )
    : [];
  const songs: SongRow[] = [];
  for (const id of ids) {
    const song = await context.app.library.getSong(id);
    if (song && matchesLibrary(song.libraryId, folderId)) {
      songs.push(song);
    }
  }
  return Response.json(
    {
      songs: await Promise.all(
        songs.map(browseArtwork(context, { songs }).song),
      ),
      offset: 0,
      limit,
      total: songs.length,
    } satisfies SentResponse<'GET /artists/{id}/top-songs'>,
    {
      headers: { 'Cache-Control': 'private, no-store' },
    },
  );
}
