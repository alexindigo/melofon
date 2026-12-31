import type { Store } from '../store/index.ts';
import { imageHash } from '../images.ts';
import type { Capability } from './manifest.ts';
import type { ArtistFacts, TrackFacts } from './reference-facts.ts';

export interface AlbumFacts {
  contract: 1;
  type: 'album';
  id: string;
  name: string | null;
  folderName: string;
  albumArtist: string | null;
  artistKind: string;
  year: number | null;
  library: { id: string; name: string };
  discCount: number;
  tracks: Record<string, unknown>[];
  ids: Record<string, string>;
}
export async function albumsFacts(
  store: Store,
  ids: readonly string[],
): Promise<Map<string, AlbumFacts>> {
  const libraries = new Map(
    (await store.catalog.forWriting.listLibraries()).map((l) => [l.id, l]),
  );
  const facts = new Map<string, AlbumFacts>();
  for (const { album, songs } of await store.catalog.albumDetails(ids)) {
    const library = libraries.get(songs[0].libraryId!);
    if (!library) continue;
    facts.set(album.id, {
      contract: 1,
      type: 'album',
      id: album.id,
      name: album.name,
      folderName: album.folderName,
      albumArtist: album.artistName,
      artistKind: album.artistKind,
      year: album.year,
      library: { id: library.id, name: library.name },
      discCount: new Set(songs.map((s) => s.disc ?? 1)).size,
      tracks: songs.map((s) => ({
        id: s.id,
        title: s.title,
        artist: s.artistName,
        albumId: s.albumId,
        disc: s.disc,
        track: s.track,
        durationMs: s.durationMs,
        year: s.year,
        genre: s.genre,
        ids: {},
      })),
      ids: {},
    });
  }
  return facts;
}
export async function albumFacts(
  store: Store,
  id: string,
): Promise<AlbumFacts | null> {
  return (await albumsFacts(store, [id])).get(id) ?? null;
}
export async function factsHash(
  capability: Capability,
  facts: AlbumFacts | ArtistFacts | TrackFacts,
): Promise<string> {
  return await imageHash(
    new TextEncoder().encode(
      JSON.stringify({ capability: capability.id, facts }),
    ),
  );
}
