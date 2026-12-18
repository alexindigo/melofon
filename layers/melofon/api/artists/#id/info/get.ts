import type { ArtistGroupRow, HatContext, HatRequest } from '#melofon/types.ts';
import { artistReferenceQuery } from '#melofon/artist-reference.ts';
import { browseArtwork } from '#melofon/browse-payloads.ts';

export default async function (request: HatRequest, context: HatContext) {
  const { artist, folderId, limit, includeNotPresent } =
    await artistReferenceQuery(request, context, true);
  const info = {
    biography: null,
    musicBrainzId: null,
    url: null,
    similarArtists: [],
  } as {
    biography: { text: string; language: string | null } | null;
    musicBrainzId: string | null;
    url: string | null;
    similarArtists: unknown[];
  };
  if (artist.kind === 'artist') {
    const values = await context.app.reference.get('artist', artist.id!, [
      'artist.biography',
      'artist.url',
      'artist.id.mbid',
    ]);
    const biography = values['artist.biography'];
    info.biography = biography == null ? null : {
      text: biography.text,
      language: biography.language ?? null,
    };
    info.musicBrainzId = artist.musicBrainzId ?? values['artist.id.mbid'] ??
      null;
    info.url = values['artist.url']?.url ?? null;
    const related = await context.app.reference.similarArtists(
      artist.id!,
      limit,
      !includeNotPresent,
      folderId,
    );
    const matches = await Promise.all(related.map(async (match) => {
      if (!match.present) {
        return {
          present: false,
          name: match.name,
          musicBrainzId: match.mbid ?? null,
        } as const;
      }
      const { artist: local } = await context.app.library.getArtistSnapshot({
        kind: 'artist',
        id: match.id,
      }, folderId);
      return local === null ? null : { present: true, local } as const;
    }));
    const artists = matches.flatMap((match): ArtistGroupRow[] =>
      match?.present ? [match.local] : []
    );
    const payload = browseArtwork(context, { artists });
    info.similarArtists = await Promise.all(
      matches.filter((match) => match !== null).map(async (match) =>
        match.present
          ? { present: true, ...await payload.artist(match.local) }
          : match
      ),
    );
  }
  return Response.json({ info }, {
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
