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

export interface ArtistInfo {
  biography: { text: string; language: string | null } | null;
  musicBrainzId: string | null;
  url: string | null;
  similarArtists: ((Artist & { present: true }) | {
    present: false;
    name: string;
    musicBrainzId: string | null;
  })[];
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
