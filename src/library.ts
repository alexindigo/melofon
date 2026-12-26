// app.library keeps filesystem/tag work outside the store's exclusive queue.
import { boundedMetadata } from './lyrics-metadata.ts';
import { createMedia, type Media } from './media.ts';
import { convertCaptions } from './video.ts';
import type { Store } from './store/index.ts';
import type {
  CatalogReads,
  CoverSources,
  LibraryRow,
  LyricsRow,
} from './store/catalog.ts';
import type { Candidate } from './store/candidates.ts';
import { inLibrary } from './libraries.ts';
import { createLyrics, type Lyrics, type LyricsEntry } from './lyrics.ts';
import { type CatalogOrder, createCatalogOrder } from './catalog-order.ts';
import { createState, type State } from './state.ts';
import type { Notify } from './notify.ts';
import type { ArtworkImage, ReadArtworkSource } from './artwork-sources.ts';
import {
  artistImagePaths,
  artworkSourceMaxBytes,
  candidateImagePath,
  embeddedPictures,
  imageContentType,
  isCoverFile,
  readCandidateImage,
  readImage,
} from './images.ts';
export type {
  AlbumPageOptions,
  AlbumRow,
  ArtistGroupRef,
  ArtistGroupRow,
  ArtistPageOptions,
  ArtistRow,
  CatalogIndexEntry,
  CatalogStatistics,
  GenrePageOptions,
  GenreRow,
  LyricsRow,
  NamePageOptions,
  RandomSongOptions,
  Search3Result,
  SearchPageOptions,
  SearchPages,
  SongPageOptions,
  SongRow,
} from './store/catalog.ts';

export interface CoverReads {
  /** Embedded (APIC) cover of an album's first song, or of a song id itself. */
  embeddedCover(
    id: string,
    maxBytes?: number,
    read?: ReadArtworkSource,
  ): Promise<ArtworkImage | null>;
  /** Absolute path of cover.{jpg,jpeg,png,webp} in album folder/root. */
  albumCoverPath(id: string): Promise<string | null>;
  /** Strong open album proposal, resolved outside the store slot. */
  candidateCover(
    id: string,
    maxBytes?: number,
    read?: ReadArtworkSource,
  ): Promise<ArtworkImage | null>;
}

/** Answers only for the songs and albums it was made for. */
export interface PageCovers extends CoverReads {
  getSong(id: string): Promise<{ albumId: string | null } | null>;
  getAlbum(id: string): Promise<object | null>;
  /** Files which may hold the embedded pictures. */
  songPaths(): string[];
  /** The albums of the songs whose file matches. */
  albumsOfSongs(matches: (path: string) => boolean): string[];
  /** Image files which these albums would show. */
  imagePaths(albumIds: readonly string[]): Promise<string[]>;
}

export interface Library extends
  CoverReads,
  Omit<
    CatalogReads,
    | 'songsForLyrics'
    | 'songForLyrics'
    | 'coverSongPath'
    | 'coverSources'
    | 'albumSongPath'
    | 'albumCoverDirectories'
    | 'artistFolders'
    | 'dedicatedArtistFolders'
  > {
  /** Shared browse policy, with a revision for conditional representations. */
  order(): Promise<CatalogOrder>;
  /** Lyrics of the bounded best artist/title match, from the shared service. */
  lyrics(query: { artist?: string; title?: string }): Promise<LyricsRow | null>;
  lyricsBySongId(id: string, vocalLayers?: boolean): Promise<LyricsEntry[]>;
  caption(
    videoId: string,
    options?: { key?: string; format?: 'srt' | 'vtt' },
  ): Promise<{ text: string; format: 'srt' | 'vtt' } | null>;
  /** The covers of one reply's songs and albums, from facts read together. */
  pageCovers(
    ids: { songs: readonly string[]; albums: readonly string[] },
  ): Promise<PageCovers>;
  artistPhoto(
    id: string,
    maxBytes?: number,
    read?: ReadArtworkSource,
  ): Promise<ArtworkImage | null>;
  artistPhotoMissing(id: string): Promise<boolean>;
}

async function localArtistPhoto(
  catalog: Pick<CatalogReads, 'artistFolders'>,
  id: string,
  maxBytes: number,
  read: ReadArtworkSource,
): Promise<ArtworkImage | null> {
  for (const folder of await catalog.artistFolders(id)) {
    let paths: string[];
    try {
      await inLibrary(folder.directory, folder.libraryPath);
      paths = await artistImagePaths(folder.directory);
    } catch {
      // A stale or redirected directory cannot supply artwork.
      continue;
    }
    for (const path of paths) {
      try {
        await inLibrary(path, folder.libraryPath);
        const image = await read(path, 'image-v1', async () => {
          const bytes = await readImage(path, maxBytes);
          return bytes
            ? { bytes, format: imageContentType(path.split('.').pop()!) }
            : null;
        });
        if (image) return image;
      } catch { /* A vanished or unreadable picture falls through. */ }
    }
  }
  return null;
}

interface CoverFacts {
  coverSongPath(id: string): Promise<string | null>;
  albumCoverDirectories(id: string): Promise<string[]>;
  albumCandidate(id: string): Promise<Candidate | null>;
  libraries(): Promise<LibraryRow[]>;
}

const direct: ReadArtworkSource = (_path, _kind, load) => load();

/** The file reads behind song and album covers. The caller decides whether
 * the facts come from the store one by one or were read for a whole page. */
function coverReads(facts: CoverFacts): CoverReads {
  return {
    async embeddedCover(id, maxBytes = Infinity, read = direct) {
      const path = await facts.coverSongPath(id);
      if (path === null) return null;
      try {
        return await read(path, 'embedded-v1', async () => {
          const meta = await boundedMetadata(path, maxBytes, {
            duration: false,
          });
          const picture = embeddedPictures(meta)[0];
          return picture
            ? { bytes: picture.data, format: picture.format }
            : null;
        });
      } catch {
        return null; // unreadable file — treated as no embedded cover
      }
    },
    async albumCoverPath(id) {
      const dirs = await facts.albumCoverDirectories(id);
      for (const dir of dirs) {
        try {
          const names: string[] = [];
          for await (const entry of Deno.readDir(dir)) {
            if (
              entry.isFile && isCoverFile(entry.name)
            ) {
              names.push(entry.name);
            }
          }
          // Conflicts are proposals only, so the displayed local choice stays stable.
          names.sort();
          if (names.length > 0) return `${dir}/${names[0]}`;
        } catch {
          // Missing/unreadable folder: try the remaining eligible directories.
        }
      }
      return null;
    },
    async candidateCover(id, maxBytes, read = direct) {
      const candidate = await facts.albumCandidate(id);
      if (candidate === null) return null;
      const library = (await facts.libraries()).find((l) =>
        l.id === candidate.libraryId
      );
      if (!library) return null;
      return await read(
        candidateImagePath(library, candidate.imageHash, candidate.imageExt),
        'image-v1',
        async () => {
          const bytes = await readCandidateImage(
            library,
            candidate.imageHash,
            candidate.imageExt,
            maxBytes,
          );
          return bytes === null
            ? null
            : { bytes, format: imageContentType(candidate.imageExt) };
        },
      );
    },
  };
}

function pageCovers(
  facts: CoverSources & {
    candidates: Map<string, Candidate>;
    libraries: LibraryRow[];
  },
): PageCovers {
  const { songs, albums, candidates, libraries } = facts;
  const reads = coverReads({
    coverSongPath: (id) =>
      Promise.resolve(albums.get(id)?.songPath ?? songs.get(id)?.path ?? null),
    albumCoverDirectories: (id) =>
      Promise.resolve(albums.get(id)?.directories ?? []),
    albumCandidate: (id) => Promise.resolve(candidates.get(id) ?? null),
    libraries: () => Promise.resolve(libraries),
  });
  // Songs of one album share one look into its folders.
  const coverPaths = new Map<string, Promise<string | null>>();
  const albumCoverPath = (id: string) => {
    const path = coverPaths.get(id) ?? reads.albumCoverPath(id);
    coverPaths.set(id, path);
    return path;
  };
  return {
    ...reads,
    albumCoverPath,
    getSong: (id) => Promise.resolve(songs.get(id) ?? null),
    getAlbum: (id) => Promise.resolve(albums.get(id) ?? null),
    songPaths: () => [
      ...[...songs.values()].map((song) => song.path),
      ...[...albums.values()].flatMap((album) => album.songPath ?? []),
    ],
    albumsOfSongs: (matches) =>
      [...songs.values()].flatMap((song) =>
        song.albumId !== null && matches(song.path) ? [song.albumId] : []
      ),
    async imagePaths(albumIds) {
      const paths = await Promise.all(albumIds.map(async (id) => {
        const candidate = candidates.get(id);
        const library = libraries.find((l) => l.id === candidate?.libraryId);
        return [
          await albumCoverPath(id) ?? [],
          candidate && library
            ? candidateImagePath(
              library,
              candidate.imageHash,
              candidate.imageExt,
            )
            : [],
        ].flat();
      }));
      return paths.flat();
    },
  };
}

export function createLibrary(
  store: Store,
  lyrics: Lyrics = createLyrics(store),
  options: { dataDir?: string; media?: Media; state?: State; notify?: Notify } =
    {},
): Library {
  const catalog = store.catalog;
  const state = options.state ?? createState(store);
  return {
    order: createCatalogOrder(state, options.notify),
    artistFolder: catalog.artistFolder,
    videoDetails: catalog.videoDetails,
    async caption(videoId, selection = {}) {
      const details = await catalog.videoDetails(videoId);
      if (!details) return null;
      const source = selection.key !== undefined
        ? details.captions.find((c) => c.key === selection.key)
        : details.captions[0];
      if (!source) return null;
      const format = selection.format ?? source.format;
      try {
        if (source.file) {
          const text = await Deno.readTextFile(source.file);
          return {
            text: source.format === format
              ? text
              : convertCaptions(text, format),
            format,
          };
        }
        const path = await catalog.songPath(videoId);
        if (!path || source.stream === undefined) return null;
        const text = await (options.media ?? createMedia()).captions(
          path,
          source.stream,
          format,
        );
        return text === null ? null : { text, format };
      } catch {
        return null;
      }
    },
    async artistPhotoMissing(id) {
      const maxBytes = await artworkSourceMaxBytes(state);
      return !await localArtistPhoto(catalog, id, maxBytes, direct) &&
        !await store.candidates.acceptedArtistPhoto(id);
    },
    async artistPhoto(id, maxBytes = Infinity, read = direct) {
      const local = await localArtistPhoto(catalog, id, maxBytes, read);
      if (local) return local;
      const candidate = await store.candidates.acceptedArtistPhoto(id) ??
        await store.candidates.strongestOpen('artist', id, 'cover');
      if (!candidate || !options.dataDir) return null;
      return await read(
        candidateImagePath(
          { path: options.dataDir },
          candidate.imageHash,
          candidate.imageExt,
        ),
        'image-v1',
        async () => {
          const bytes = await readCandidateImage(
            { path: options.dataDir! },
            candidate.imageHash,
            candidate.imageExt,
            maxBytes,
          );
          return bytes
            ? { bytes, format: imageContentType(candidate.imageExt) }
            : null;
        },
      );
    },
    listArtists: catalog.listArtists,
    artistsPage: catalog.artistsPage,
    getArtistSnapshot: catalog.getArtistSnapshot,
    getArtistSongs: catalog.getArtistSongs,
    artistAlbumsPage: catalog.artistAlbumsPage,
    getArtist: catalog.getArtist,
    artistById: catalog.artistById,
    artistIds: catalog.artistIds,
    albumsByArtist: catalog.albumsByArtist,
    albumsWithoutArtist: catalog.albumsWithoutArtist,
    listAlbums: catalog.listAlbums,
    albumsById: catalog.albumsById,
    getAlbum: catalog.getAlbum,
    albumsPage: catalog.albumsPage,
    getAlbumSnapshot: catalog.getAlbumSnapshot,
    getSong: catalog.getSong,
    getSongSnapshot: catalog.getSongSnapshot,
    songsSnapshot: catalog.songsSnapshot,
    songsPage: catalog.songsPage,
    search3: catalog.search3,
    searchSongs: catalog.searchSongs,
    searchPages: catalog.searchPages,
    songPath: catalog.songPath,
    videos: catalog.videos,
    videosPage: catalog.videosPage,
    getVideoSnapshot: catalog.getVideoSnapshot,
    randomSongs: catalog.randomSongs,
    listSongs: catalog.listSongs,
    listGenres: catalog.listGenres,
    genresPage: catalog.genresPage,
    statistics: catalog.statistics,
    songsByGenre: catalog.songsByGenre,
    lyrics: lyrics.legacy,
    lyricsBySongId: lyrics.bySongId,
    ...coverReads({
      coverSongPath: catalog.coverSongPath,
      albumCoverDirectories: catalog.albumCoverDirectories,
      albumCandidate: (id) =>
        store.candidates.strongestOpen('album', id, 'cover'),
      libraries: catalog.listLibraries,
    }),
    async pageCovers(ids) {
      const { songs, albums } = await catalog.coverSources(ids);
      const candidates = await store.candidates.strongestOpenCovers(
        [...albums.keys()],
      );
      const libraries = candidates.size ? await catalog.listLibraries() : [];
      return pageCovers({ songs, albums, candidates, libraries });
    },
  };
}
