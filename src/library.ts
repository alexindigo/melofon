// app.library keeps filesystem/tag work outside the store's exclusive queue.
import { boundedMetadata } from './lyrics-metadata.ts';
import { createMedia, type Media } from './media.ts';
import { convertCaptions } from './video.ts';
import type { Store } from './store/index.ts';
import type { ArtistPhotoFolder } from './store/artist-folders.ts';
import type {
  ArtistCoverSource,
  CatalogReads,
  CoverSources,
  LibraryRow,
  LyricsRow,
  SongFileFacts,
} from './store/catalog.ts';
import type { Candidate } from './store/candidates.ts';
import { inLibrary } from './libraries.ts';
import { openSong } from './song-file.ts';
import {
  createLyrics,
  type Lyrics,
  type LyricsEntry,
  unchangedFile,
} from './lyrics.ts';
import { type CatalogOrder, createCatalogOrder } from './catalog-order.ts';
import { createState, type State } from './state.ts';
import type { Notify } from './notify.ts';
import {
  type ArtworkImage,
  type ReadArtworkSource,
  readDirect,
} from './artwork-sources.ts';

import {
  artworkSourceMaxBytes,
  candidateImagePath,
  embeddedPictures,
  imageContentType,
  isCoverFile,
  listArtistImages,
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
import {
  listFolderNow,
  listFolderToShow,
  type ListLibraryFolder,
  readLibraryFile,
} from './library-files.ts';

export interface CoverReads {
  /** Embedded (APIC) cover of an album's first song, or of a song id itself. */
  embeddedCover<T>(
    id: string,
    maxBytes: number,
    read: ReadArtworkSource<T>,
  ): Promise<T | null>;
  /** Absolute path of cover.{jpg,jpeg,png,webp} in album folder/root. */
  albumCoverPath(id: string): Promise<string | null>;
  /** Strong open album proposal, resolved outside the store slot. */
  candidateCover<T>(
    id: string,
    maxBytes: number,
    read: ReadArtworkSource<T>,
  ): Promise<T | null>;
}

/** Answers only for the songs, albums and artists it was made for. */
export interface PageCovers extends CoverReads {
  getSong(id: string): Promise<{ albumId: string | null } | null>;
  getAlbum(id: string): Promise<object | null>;
  getArtist(id: string): Promise<{ firstAlbumId: string | null } | null>;
  artistPhoto: Library['artistPhoto'];
  /** Files which may hold the embedded pictures. */
  songPaths(): string[];
  /** The albums of the songs whose file matches. */
  albumsOfSongs(matches: (path: string) => boolean): string[];
  /** Image files which each artist would show, by artist. */
  artistPhotoPaths(): Promise<Map<string, string[]>>;
  /** Image files which these albums would show. */
  imagePaths(albumIds: readonly string[]): Promise<string[]>;
  /** Whether a folder of this album or artist could not be read, so that a
   * picture may be missed. */
  uncertain(id: string): boolean;
}

export interface Library extends
  CoverReads,
  Omit<
    CatalogReads,
    | 'songsForLyrics'
    | 'songForLyrics'
    | 'coverSongPath'
    | 'songCoverSources'
    | 'coverSources'
    | 'albumSongPath'
    | 'albumCoverDirectories'
    | 'artistFolders'
    | 'dedicatedArtistFolders'
    | 'artistCoverSources'
  > {
  /** Opens the file of a song which the catalog has told of. If it is not there
   * any more, it is looked for where the catalog has it now. */
  openSong<T>(
    song: { id: string; path: string },
    open: (path: string) => Promise<T | null>,
  ): Promise<T | null>;
  /** Shared browse policy, with a revision for conditional representations. */
  order(): Promise<CatalogOrder>;
  /** Lyrics of the bounded best artist/title match, from the shared service. */
  lyrics(query: { artist?: string; title?: string }): Promise<LyricsRow | null>;
  lyricsBySongId(id: string, vocalLayers?: boolean): Promise<LyricsEntry[]>;
  caption(
    videoId: string,
    options?: { key?: string; format?: 'srt' | 'vtt' },
  ): Promise<{ text: string; format: 'srt' | 'vtt' } | null>;
  /** The pictures of one reply's songs, albums and artists, from facts read
   * together. `list`: whether they are shown, or decide what is stored.
   * `unreadable`: a folder could not be listed. */
  pageCovers(
    ids: {
      songs?: readonly string[];
      albums?: readonly string[];
      artists?: readonly string[];
    },
    list: ListLibraryFolder,
    unreadable?: () => void,
  ): Promise<PageCovers>;
  /** A single song's own picture, before any album cover facts are needed. */
  songCover<T>(
    id: string,
    maxBytes: number,
    read: ReadArtworkSource<T>,
  ): Promise<{ albumId: string | null; image: T | null } | null>;
  artistPhoto<T>(
    id: string,
    maxBytes: number,
    read: ReadArtworkSource<T>,
  ): Promise<T | null>;
  artistPhotoMissing(id: string): Promise<boolean>;
  /** Which of these artists have no local photo and no accepted one. */
  artistPhotosMissing(ids: readonly string[]): Promise<MissingPictures>;
  /** Which of these albums have no local cover, neither a file nor embedded in
   * one of their songs. */
  albumCoversMissing(ids: readonly string[]): Promise<MissingPictures>;
}

export interface MissingPictures {
  missing: Set<string>;
  /** The picture files because of which the others are not missing any. */
  files: string[];
}

interface ArtistPhotoFacts {
  artistFolders(id: string): Promise<ArtistPhotoFolder[]>;
  shownArtistPhoto(id: string): Promise<Candidate | null>;
  unreadable?(directory: string): void;
  list: ListLibraryFolder;
}

/** One which vanished or cannot be read is left out: the reader tells of it. */
async function pictureAt<T>(
  path: string,
  maxBytes: number,
  read: ReadArtworkSource<T>,
): Promise<T | null> {
  try {
    return await read(path, 'image-v1', async () => {
      const bytes = await readImage(path, maxBytes);
      return bytes
        ? { bytes, format: imageContentType(path.split('.').pop()!) }
        : null;
    });
  } catch {
    return null;
  }
}

/** The file reads behind artist photos, from one artist's facts or a page's. */
function artistPhotoReads(facts: ArtistPhotoFacts, dataDir?: string) {
  // Artists who share an album folder share one look into it.
  const listed = new Map<string, Promise<string[]>>();
  async function list({ directory, libraryPath }: ArtistPhotoFolder) {
    try {
      await inLibrary(directory, libraryPath);
      return await listArtistImages(directory, facts.list);
    } catch {
      // A stale or redirected directory cannot supply artwork.
      facts.unreadable?.(directory);
      return [];
    }
  }
  const imagesIn = (folder: ArtistPhotoFolder) => {
    const paths = listed.get(folder.directory) ?? list(folder);
    listed.set(folder.directory, paths);
    return paths;
  };
  const chosenPath = ({ imageHash, imageExt }: Candidate) =>
    candidateImagePath({ path: dataDir! }, imageHash, imageExt);
  async function local<T>(
    id: string,
    maxBytes: number,
    read: ReadArtworkSource<T>,
  ): Promise<T | null> {
    for (const folder of await facts.artistFolders(id)) {
      for (const path of await imagesIn(folder)) {
        try {
          await inLibrary(path, folder.libraryPath);
        } catch {
          facts.unreadable?.(folder.directory);
          continue;
        }
        const image = await pictureAt(path, maxBytes, read);
        if (image) return image;
      }
    }
    return null;
  }
  return {
    local,
    async artistPhoto<T>(
      id: string,
      maxBytes: number,
      read: ReadArtworkSource<T>,
    ): Promise<T | null> {
      const image = await local(id, maxBytes, read);
      if (image) return image;
      const chosen = await facts.shownArtistPhoto(id);
      if (!chosen || !dataDir) return null;
      return await pictureAt(chosenPath(chosen), maxBytes, read);
    },
    /** The files which this artist would show first. */
    async paths(id: string): Promise<string[]> {
      const chosen = dataDir ? await facts.shownArtistPhoto(id) : null;
      const paths = chosen ? [chosenPath(chosen)] : [];
      for (const folder of await facts.artistFolders(id)) {
        const images = await imagesIn(folder);
        if (images.length) return [...images, ...paths];
      }
      return paths;
    },
  };
}

/** Whether one of these songs has a picture. Only files are read which changed
 * since their scan. */
async function anyEmbeddedCover(
  files: readonly SongFileFacts[],
): Promise<boolean> {
  const changed = [];
  for (const file of files) {
    if (!file.scanned || !await unchangedFile(file)) changed.push(file);
    else if (file.hasPicture) return true;
  }
  for (const { path } of changed) {
    if (await embeddedCoverAt(path, Infinity, readDirect)) return true;
  }
  return false;
}

interface CoverFacts {
  coverSongPath(id: string): Promise<string | null>;
  albumCoverDirectories(id: string): Promise<string[]>;
  albumCandidate(id: string): Promise<Candidate | null>;
  libraries(): Promise<LibraryRow[]>;
  list: ListLibraryFolder;
  unreadable?(directory: string): void;
}

async function embeddedCoverAt<T>(
  path: string | null,
  maxBytes: number,
  read: ReadArtworkSource<T>,
): Promise<T | null> {
  if (path === null) return null;
  try {
    return await read(path, 'embedded-v1', async () => {
      const meta = await boundedMetadata(path, maxBytes, { duration: false });
      const picture = embeddedPictures(meta)[0];
      return picture ? { bytes: picture.data, format: picture.format } : null;
    });
  } catch {
    return null; // unreadable file - treated as no embedded cover
  }
}

/** The file reads behind song and album covers. The caller decides whether
 * the facts come from the store one by one or were read for a whole page. */
function coverReads(facts: CoverFacts): CoverReads {
  return {
    async embeddedCover(id, maxBytes, read) {
      return await embeddedCoverAt(
        await facts.coverSongPath(id),
        maxBytes,
        read,
      );
    },
    async albumCoverPath(id) {
      const dirs = await facts.albumCoverDirectories(id);
      for (const dir of dirs) {
        try {
          const names: string[] = [];
          for (const entry of await facts.list(dir)) {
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
          facts.unreadable?.(dir);
        }
      }
      return null;
    },
    async candidateCover(id, maxBytes, read) {
      const candidate = await facts.albumCandidate(id);
      if (candidate === null) return null;
      const library = (await facts.libraries()).find((l) =>
        l.id === candidate.libraryId
      );
      if (!library) return null;
      return await pictureAt(
        candidateImagePath(library, candidate.imageHash, candidate.imageExt),
        maxBytes,
        read,
      );
    },
  };
}

function pageCovers(
  facts: CoverSources & {
    candidates: Map<string, Candidate>;
    libraries: LibraryRow[];
    artists: Map<string, ArtistCoverSource>;
    artistPhotos: Map<string, Candidate>;
  },
  list: ListLibraryFolder,
  dataDir?: string,
  told?: () => void,
): PageCovers {
  const { songs, albums, candidates, libraries, artists, artistPhotos } = facts;
  const unread = new Set<string>();
  const unreadable = (directory: string) => {
    unread.add(directory);
    told?.();
  };
  const photos = artistPhotoReads({
    artistFolders: (id) => Promise.resolve(artists.get(id)?.folders ?? []),
    shownArtistPhoto: (id) => Promise.resolve(artistPhotos.get(id) ?? null),
    list,
    unreadable,
  }, dataDir);
  const reads = coverReads({
    coverSongPath: (id) =>
      Promise.resolve(albums.get(id)?.songPath ?? songs.get(id)?.path ?? null),
    albumCoverDirectories: (id) =>
      Promise.resolve(albums.get(id)?.directories ?? []),
    albumCandidate: (id) => Promise.resolve(candidates.get(id) ?? null),
    libraries: () => Promise.resolve(libraries),
    list,
    unreadable,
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
    uncertain: (id) =>
      [
        ...albums.get(id)?.directories ?? [],
        ...(artists.get(id)?.folders ?? []).map(({ directory }) => directory),
      ].some((directory) => unread.has(directory)),
    albumCoverPath,
    getSong: (id) => Promise.resolve(songs.get(id) ?? null),
    getAlbum: (id) => Promise.resolve(albums.get(id) ?? null),
    getArtist: (id) => Promise.resolve(artists.get(id) ?? null),
    artistPhoto: photos.artistPhoto,
    artistPhotoPaths: async () =>
      new Map(
        await Promise.all(
          [...artists.keys()].map(async (id) =>
            [id, await photos.paths(id)] as const
          ),
        ),
      ),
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
  options: {
    dataDir?: string;
    media?: Media;
    state?: State;
    notify?: Notify;
    /** For somebody who acts on the answers, see `bothWays`. */
    forWriting?: boolean;
  } = {},
): Library {
  const { forWriting } = options;
  const catalog = forWriting
    ? { ...store.catalog, ...store.catalog.forWriting }
    : store.catalog;
  const candidates = forWriting
    ? { ...store.candidates, ...store.candidates.forWriting }
    : store.candidates;
  const state = options.state ?? createState(store);
  async function artistPhotosMissing(
    ids: readonly string[],
  ): Promise<MissingPictures> {
    const maxBytes = await artworkSourceMaxBytes(state);
    const accepted = await candidates.acceptedArtistPhotos(ids);
    const artists = await catalog.artistCoverSources(
      ids.filter((id) => !accepted.has(id)),
    );
    const photos = artistPhotoReads({
      artistFolders: (id) => Promise.resolve(artists.get(id)?.folders ?? []),
      shownArtistPhoto: () => Promise.resolve(null),
      list: listFolderNow,
    });
    const missing = new Set<string>();
    const files: string[] = [];
    for (const id of ids) {
      if (accepted.has(id)) continue;
      const read: ReadArtworkSource<ArtworkImage> = async (
        path,
        kind,
        load,
      ) => {
        const image = await readDirect(path, kind, load);
        if (image) files.push(path);
        return image;
      };
      if (!await photos.local(id, maxBytes, read)) missing.add(id);
    }
    return { missing, files };
  }
  const artistPhotos = () =>
    artistPhotoReads({
      artistFolders: catalog.artistFolders,
      shownArtistPhoto: async (id) =>
        (await candidates.shownArtistPhotos([id])).get(id) ?? null,
      list: listFolderToShow,
    }, options.dataDir);
  return {
    order: createCatalogOrder(state, options.notify),
    artistFolder: catalog.artistFolder,
    openSong: (song, open) => openSong(store.catalog, song, open),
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
          const text = new TextDecoder().decode(
            await readLibraryFile(source.file),
          );
          return {
            text: source.format === format
              ? text
              : convertCaptions(text, format),
            format,
          };
        }
        const path = await catalog.songPath(videoId);
        if (!path || source.stream === undefined) return null;
        const { stream } = source;
        const media = options.media ?? createMedia();
        const text = await openSong(
          store.catalog,
          { id: videoId, path },
          (path) => media.captions(path, stream, format),
        );
        return text === null ? null : { text, format };
      } catch {
        return null;
      }
    },
    async artistPhotoMissing(id) {
      return (await artistPhotosMissing([id])).missing.has(id);
    },
    artistPhotosMissing,
    async albumCoversMissing(ids) {
      const files = Map.groupBy(
        await catalog.songFileFacts({ albums: ids }),
        (file) => file.albumId!,
      );
      const without = [];
      for (const id of ids) {
        if (!await anyEmbeddedCover(files.get(id) ?? [])) without.push(id);
      }
      const { albums } = await catalog.coverSources({
        songs: [],
        albums: without,
      });
      const covers = coverReads({
        coverSongPath: () => Promise.resolve(null),
        albumCoverDirectories: (id) =>
          Promise.resolve(albums.get(id)?.directories ?? []),
        albumCandidate: () => Promise.resolve(null),
        libraries: () => Promise.resolve([]),
        list: listFolderNow,
      });
      const missing = new Set<string>();
      const found: string[] = [];
      for (const id of without) {
        const path = await covers.albumCoverPath(id);
        if (path) found.push(path);
        else missing.add(id);
      }
      return { missing, files: found };
    },
    artistPhoto: (id, maxBytes, read) =>
      artistPhotos().artistPhoto(id, maxBytes, read),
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
      albumCandidate: (id) => candidates.strongestOpen('album', id, 'cover'),
      libraries: catalog.listLibraries,
      list: listFolderToShow,
    }),
    async songCover(id, maxBytes, read) {
      const song = (await catalog.songCoverSources([id])).get(id);
      return song
        ? {
          albumId: song.albumId,
          image: await embeddedCoverAt(song.path, maxBytes, read),
        }
        : null;
    },
    async pageCovers(
      { songs: songIds = [], albums: albumIds = [], artists: artistIds = [] },
      list,
      unreadable,
    ) {
      const artists = await catalog.artistCoverSources(artistIds);
      const { songs, albums } = await catalog.coverSources({
        songs: songIds,
        albums: [
          ...albumIds,
          ...[...artists.values()].flatMap((a) => a.firstAlbumId ?? []),
        ],
      });
      const covers = await candidates.strongestOpenCovers(
        [...albums.keys()],
      );
      const libraries = covers.size ? await catalog.listLibraries() : [];
      return pageCovers(
        {
          songs,
          albums,
          candidates: covers,
          libraries,
          artists,
          artistPhotos: await candidates.shownArtistPhotos([
            ...artists.keys(),
          ]),
        },
        list,
        options.dataDir,
        unreadable,
      );
    },
  };
}
