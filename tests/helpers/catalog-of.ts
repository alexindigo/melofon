import type { CatalogSnapshot } from '../../src/store/catalog.ts';

/** A catalog of any size, with songs which differ only in their names. The
 * first `known` songs are in the catalog which it replaces. */
export function catalogOf(
  songs: number,
  known = 0,
  title = 'song',
): CatalogSnapshot {
  const names = Array.from({ length: songs }, (_, i) => `song ${i}`);
  return {
    artists: [{ id: 'artist', name: 'Artist' }],
    albums: [{
      id: 'album',
      libraryId: 'music',
      rootDir: 'Album',
      name: 'Album',
      albumArtistId: 'artist',
      artistName: 'Artist',
      artistKind: 'tagged',
      folderName: 'Album',
    }],
    albumIdentities: [{ id: 'album', libraryId: 'music', rootDir: 'Album' }],
    albumEvents: [],
    events: [],
    retainedIds: names.slice(0, known),
    files: names.map((name) => ({
      id: name,
      path: `/music/Album/${name}.mp3`,
      rel: `Album/${name}.mp3`,
      libraryId: 'music',
      stat: { size: 1, mtime_ms: 1, dev: 1, ino: 1 },
      fingerprint: name,
      fingerprintScanned: true,
      pcmMd5: null,
      title: `${title} ${name}`,
      albumId: 'album',
      artistId: 'artist',
      track: 1,
      disc: null,
      durationMs: 1000,
      genre: null,
      year: null,
      isVideo: false,
    })),
  };
}
