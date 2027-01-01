import type { Store } from '../store/index.ts';
import type { ReferenceType } from '../reference-types.ts';

export interface ArtistFacts {
  contract: 1;
  type: 'artist';
  id: string;
  name: string;
  ids: Record<string, string>;
  albums: string[];
}
export interface TrackFacts {
  contract: 1;
  type: 'track';
  id: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  durationMs: number | null;
  ids: Record<string, string>;
  artistIds: Record<string, string>;
}
const mbidOf = (mbid: string | null | undefined): Record<string, string> =>
  mbid ? { mbid } : {};

/** Facts of known artists. Synthetic various/unknown kinds have no artists row.
 * Never look them up by a protocol-built display label, even if supplied as an
 * id. */
export async function artistFacts(
  store: Store,
  ids: readonly string[],
): Promise<Map<string, ArtistFacts>> {
  const facts = new Map<string, ArtistFacts>();
  for (const [id, artist] of await store.catalog.artistDetails(ids)) {
    if (!artist.name.trim()) continue;
    facts.set(id, {
      contract: 1,
      type: 'artist',
      id,
      name: artist.name,
      ids: mbidOf(artist.musicBrainzId),
      albums: artist.albums,
    });
  }
  return facts;
}

export async function trackFacts(
  store: Store,
  ids: readonly string[],
): Promise<Map<string, TrackFacts>> {
  const { rows } = await store.catalog.forWriting.songsSnapshot(ids);
  const artists = await store.catalog.artistDetails(
    [...new Set(rows.flatMap((song) => song.artistId ?? []))],
  );
  const facts = new Map<string, TrackFacts>();
  for (const song of rows) {
    const isrc = song.metadata?.isrc?.[0];
    facts.set(song.id, {
      contract: 1,
      type: 'track',
      id: song.id,
      title: song.title,
      artist: song.artistName,
      album: song.albumName,
      durationMs: song.durationMs,
      ids: {
        ...mbidOf(song.metadata?.recordingMbid),
        ...(isrc ? { isrc } : {}),
      },
      artistIds: mbidOf(artists.get(song.artistId ?? '')?.musicBrainzId),
    });
  }
  return facts;
}

export async function referenceFacts(
  store: Store,
  type: ReferenceType,
  id: string,
): Promise<ArtistFacts | TrackFacts | null> {
  const facts = await (type === 'artist' ? artistFacts : trackFacts)(
    store,
    [id],
  );
  return facts.get(id) ?? null;
}
