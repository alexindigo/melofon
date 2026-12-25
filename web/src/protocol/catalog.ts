import type { Album, Artist, Page, Song } from './types.ts';

export interface Library {
  id: string;
  name: string;
  isAvailable: boolean;
}

export interface Folder {
  libraryId: string;
  path: string;
  name: string;
}

export interface Genre {
  name: string;
  songCount: number;
  albumCount: number;
}

export interface IndexEntry {
  key: string;
  label: string;
  offset: number;
  count: number;
}

export type CollectionPage<K extends string, T> = Page & Record<K, T[]>;
export type IndexedPage<K extends string, T> = CollectionPage<K, T> & {
  index: IndexEntry[] | null;
  ignoredArticles: string[] | null;
};

export interface AlbumDetail extends Album {
  songs: Song[];
}

export interface Biography {
  text: string;
  language: string | null;
}

export type LocalArtist = Artist & { present: true };

export interface AbsentArtist {
  present: false;
  name: string;
  musicBrainzId: string | null;
}

export interface ArtistInfo {
  biography: Biography | null;
  musicBrainzId: string | null;
  url: string | null;
  similarArtists: (LocalArtist | AbsentArtist)[];
}

export interface SearchResults {
  albums: CollectionPage<'albums', Album>;
  artists: CollectionPage<'artists', Artist>;
  songs: CollectionPage<'songs', Song>;
}

export interface FolderResults {
  folder: Folder | null;
  folders: CollectionPage<'folders', Folder>;
  songs: CollectionPage<'songs', Song>;
}

/** One entry per requested occurrence that exists, in request order. */
export interface SongBatch {
  songs: Song[];
  missingIds: string[];
}

/** `version` binds the page to one playlist snapshot. */
export type PlaylistSongs = CollectionPage<'songs', Song> & {
  /** Absent on servers without playlists-versioned. */
  version?: number;
};

export interface CatalogStatistics {
  songCount: number;
  videoCount: number;
  durationMs: number;
  albumCount: number;
  artistCount: number;
  browseArtistCount: number;
}
