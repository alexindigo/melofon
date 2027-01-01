// Catalog data access. Every public operation owns one exclusive engine slot.
import { atomic, type Engine, esc, type Queries } from './engine.ts';
import { idSet, type Row, rowSets } from './row-sets.ts';
import { userIdForName } from './users.ts';
import {
  artistAlbumFolderFilter,
  type LibraryFilter,
  libraryPredicate,
  naturalKeySql,
  requireLibraries,
  sortKeySql,
} from './catalog-sql.ts';
import { isAlbumFolderHint } from '../albums.ts';
import {
  type ArtistFolder,
  type ArtistPhotoFolder,
  rankArtistFolders,
} from './artist-folders.ts';
import { LibraryError, LibrarySourcesChanged } from '../library-errors.ts';
import type { AlbumMetadata, SongMetadata } from '../metadata.ts';
import type { VideoDetails } from '../video.ts';
import type { LyricsSource } from '../lyrics.ts';
import type { LocalVersion } from './candidates.ts';
import type { AlbumInput } from '../albums.ts';
import { pathKey } from '../naming.ts';
import { createRenames } from '../song-file.ts';
import type { Neighbour, PlacedAlbum, PlacedSong } from '../name-plans.ts';
import { covered, coversLibraries, type ScanCoverage } from '../scan-scope.ts';
import { type ScanResult, writeScanResult } from './scan.ts';
import { advanceCatalogRevision, catalogRevision } from './catalog-revision.ts';
import { trackPlaylistVisibility } from './playlist-versions.ts';
import {
  addPictures,
  type CatalogChanges,
  type PictureFile,
  pictureFolders,
  pictureKeys,
  type PictureSources,
  trackCatalogChanges,
  writePictures,
} from './catalog-changes.ts';
import type { createLookupsStore } from './lookups.ts';
import { isArtistFile, isCoverFile } from '../images.ts';
import type { createClientQueueStore } from './clientqueue.ts';
import { type PersonalFilter, personalPredicates } from './annotations.ts';
import {
  albumMetadataColumns,
  metadataRow,
  metadataSelect,
  songMetadataColumns,
} from './catalog-metadata.ts';
import type {
  Album,
  AlbumEvent,
  AlbumIdentity,
  ArtistKind,
} from '../albums.ts';

export interface ArtistRow {
  id: string;
  name: string;
  musicBrainzId: string | null;
  /** Present when files carry an artist sort tag. */
  sortName?: string;
  roles?: string[];
  albumCount: number;
  /** Resolved text/grouping key on opted-in lists; natural tokens stay internal. */
  sortKey?: string;
}

export interface AlbumRow {
  metadata?: AlbumMetadata;
  id: string;
  name: string | null;
  artistId: string | null;
  artistName: string | null;
  artistKind: ArtistKind;
  folderName: string;
  songCount: number;
  durationMs: number;
  /** Newest song year on the album (null when no song carries a year). */
  year: number | null;
  /** Earliest first-seen time among the album's listed files. */
  createdAtMs: number | null;
}

export interface SongRow {
  pictureHash?: string | null;
  metadata?: SongMetadata;
  id: string;
  path: string;
  /** Source this file was scanned from (null only for pre-M3 rows). */
  libraryId: string | null;
  /** Absolute path of that source's root — hats relativize `path` against it. */
  libraryPath: string | null;
  title: string | null;
  /** Basename without extension; a filesystem fact, never a display label. */
  fileName: string;
  albumId: string | null;
  albumName: string | null;
  albumFolderName: string | null;
  artistId: string | null;
  artistName: string | null;
  track: number | null;
  disc: number | null;
  durationMs: number | null;
  size: number | null;
  genre: string | null;
  year: number | null;
  /** Retained first observation, independent of file mtime and retagging. */
  firstSeenMs: number | null;
  /** M4: row is a music video (probe-decided at scan), else an audio file. */
  isVideo: boolean;
  suffix: string;
  contentType: string;
}

export interface GenreRow {
  name: string;
  songCount: number;
  albumCount: number;
}

export interface GenrePageOptions {
  ignoredArticles?: string[];
  natural?: boolean;
  folderId?: LibraryFilter;
  offset: number;
  limit: number;
}

/** Live indexed media, not the last scan's acquisition counts. */
export interface CatalogStatistics {
  /** All indexed media, including music videos (the song ID namespace). */
  songCount: number;
  /** Subset of songCount, never added to it. */
  videoCount: number;
  /** Sum over all songs/videos; unknown durations contribute zero. */
  durationMs: number;
  albumCount: number;
  /** Distinct real track and album credits, excluding synthetic groups. */
  artistCount: number;
  /** Album-artist root population, including present various/unknown groups. */
  browseArtistCount: number;
}

export interface LyricsRow {
  artist: string | null;
  title: string | null;
  text: string;
}

export interface Search3Result {
  artists: ArtistRow[];
  albums: AlbumRow[];
  songs: SongRow[];
}

interface SongSearchOptions {
  artist?: string;
  album?: string;
  title?: string;
  text?: string;
  addedAfterMs?: number;
  folderId?: LibraryFilter;
  offset: number;
  limit: number;
}

export interface RandomSongOptions {
  size: number;
  folderId?: LibraryFilter;
  genre?: string;
  fromYear?: number;
  toYear?: number;
}

export interface NameSortOptions {
  ignoredArticles?: string[];
  /** Folded text and arbitrary-length numeric tokens; off unless opted in. */
  natural?: boolean;
  /** Prefer tagged sort names; off unless explicitly requested by the caller. */
  sortTags?: boolean;
}

/** Optional page-only controls; legacy list defaults are unaffected. */
export interface NamePageOptions extends NameSortOptions {
  descending?: boolean;
  /** Full-sequence index runs are defined only for name-ordered pages. */
  index?: boolean;
}

/** Contiguous runs of resolved text initials; labels belong to the hat. */
export interface CatalogIndexEntry {
  initial: string | null;
  kind: 'text' | 'unknown' | 'various';
  offset: number;
  count: number;
}

export interface AlbumPageOptions extends NamePageOptions {
  sort:
    | 'name'
    | 'artist'
    | 'year'
    | 'newest'
    | 'genre'
    | 'random'
    | PersonalAlbumSort;
  username?: string;
  /** Required for random pages; independent of connection/process RNG state. */
  seed?: string;
  offset: number;
  limit: number;
  folderId?: LibraryFilter;
  genre?: string;
  fromYear?: number;
  toYear?: number;
  personalFilter?: PersonalFilter;
}

export interface SongPageOptions extends NamePageOptions {
  sort: 'name' | 'artist' | 'year' | 'newest' | 'random';
  /** Required for random pages; independent of connection/process RNG state. */
  seed?: string;
  offset: number;
  limit: number;
  folderId?: LibraryFilter;
  genre?: string;
  fromYear?: number;
  toYear?: number;
  personalFilter?: PersonalFilter;
}

/** Factual groups only: hats own placeholder IDs and labels. */
export type ArtistGroupRef =
  | { kind: 'artist'; id: string }
  | { kind: 'various' | 'unknown' };
export interface ArtistGroupRow {
  kind: 'artist' | 'various' | 'unknown';
  id: string | null;
  name: string | null;
  musicBrainzId: string | null;
  sortName: string | null;
  albumCount: number;
}
export interface ArtistPageOptions extends NamePageOptions {
  folderId?: LibraryFilter;
  offset: number;
  limit: number;
  personalFilter?: PersonalFilter;
}

export interface SearchPageOptions extends NameSortOptions {
  folderId?: LibraryFilter;
  artists: { offset: number; limit: number };
  albums: { offset: number; limit: number };
  songs: { offset: number; limit: number };
}

export interface SearchPages {
  artists: { rows: ArtistGroupRow[]; total: number };
  albums: { rows: AlbumRow[]; total: number };
  songs: { rows: SongRow[]; total: number };
  revision: string;
}

export interface CatalogReads {
  artistsPage(opts: ArtistPageOptions): Promise<{
    index?: CatalogIndexEntry[];
    rows: ArtistGroupRow[];
    total: number;
    revision: string;
  }>;
  getArtistSnapshot(ref: ArtistGroupRef, folderId?: LibraryFilter): Promise<{
    artist: ArtistGroupRow | null;
    revision: string;
  }>;
  getArtistSongs(ref: ArtistGroupRef): Promise<
    {
      artist: ArtistGroupRow;
      songs: SongRow[];
    } | null
  >;
  artistAlbumsPage(ref: ArtistGroupRef, opts: ArtistPageOptions): Promise<{
    index?: CatalogIndexEntry[];
    artist: ArtistGroupRow | null;
    rows: AlbumRow[];
    total: number;
    revision: string;
  }>;
  /** Album artists (artists with at least one album), alphabetically. */
  listArtists(
    folderId?: string,
    opts?: NameSortOptions,
  ): Promise<ArtistRow[]>;
  /** One album artist by ID (null when unknown or has no albums). */
  getArtist(id: string): Promise<ArtistRow | null>;
  /** Any catalog artist, including track-only performers with zero albums. */
  artistById(id: string): Promise<ArtistRow | null>;
  /** Every present artist, including track-only performers, scoped to a library. */
  artistIds(folderId?: string): Promise<string[]>;
  /** Albums of one album artist, alphabetically. */
  albumsByArtist(artistId: string, opts?: NameSortOptions): Promise<AlbumRow[]>;
  albumsWithoutArtist(
    kind: 'various' | 'unknown',
    opts?: NameSortOptions & { folderId?: string },
  ): Promise<AlbumRow[]>;
  /** Album lists for getAlbumList/getAlbumList2-shaped hats. Personal sorts
   * need `username`; `genre` sort needs `genre`. */
  listAlbums(
    opts: NameSortOptions & {
      sort:
        | 'name'
        | 'artist'
        | 'random'
        | 'newest'
        | 'starred'
        | 'highest'
        | 'frequent'
        | 'recent'
        | 'genre'
        | 'year';
      size: number;
      offset: number;
      folderId?: string;
      genre?: string;
      username?: string;
      /** `year` sort: range bounds (either order; from > to is newest-first). */
      fromYear?: number;
      toYear?: number;
    },
  ): Promise<AlbumRow[]>;
  /** The given albums (unknown ids skipped), by id. With `folderId`, only
   * albums with a file in that source, counted and timed within it exactly
   * as listAlbums scopes them. */
  albumsById(ids: string[], opts: { folderId?: string }): Promise<AlbumRow[]>;
  getAlbum(id: string): Promise<{ album: AlbumRow; songs: SongRow[] } | null>;
  /** Bounded album facts and exact pre-page total in one slot. The revision
   * covers catalog facts only, never personal selection dependencies. */
  albumsPage(opts: AlbumPageOptions): Promise<{
    index?: CatalogIndexEntry[];
    rows: AlbumRow[];
    total: number;
    revision: string;
  }>;
  getAlbumSnapshot(id: string, folderId?: LibraryFilter): Promise<{
    detail: { album: AlbumRow; songs: SongRow[] } | null;
    revision: string;
  }>;
  getSong(id: string): Promise<SongRow | null>;
  /** Facts and their persistent revision, read under one exclusive slot. */
  getSongSnapshot(
    id: string,
  ): Promise<{ song: SongRow | null; revision: string }>;
  songsSnapshot(ids: readonly string[]): Promise<{
    rows: SongRow[];
    revision: string;
  }>;
  /** Bounded eligible songs, exact pre-page total and revision in one slot. */
  songsPage(opts: SongPageOptions): Promise<{
    index?: CatalogIndexEntry[];
    rows: SongRow[];
    total: number;
    revision: string;
  }>;
  search3(
    query: string,
    opts: NameSortOptions & {
      artistCount: number;
      artistOffset: number;
      albumCount: number;
      albumOffset: number;
      songCount: number;
      songOffset: number;
      folderId?: string;
    },
  ): Promise<Search3Result>;
  searchSongs(opts: SongSearchOptions): Promise<{
    rows: SongRow[];
    total: number;
  }>;
  searchPages(query: string, opts: SearchPageOptions): Promise<SearchPages>;
  /** Absolute path of a song's audio file, for app.stream. */
  songPath(id: string): Promise<string | null>;
  /** All music videos in the catalog (getVideos). */
  videos(folderId?: string): Promise<SongRow[]>;
  videosPage(opts: ArtistPageOptions): Promise<{
    rows: SongRow[];
    total: number;
    revision: string;
  }>;
  getVideoSnapshot(id: string, folderId?: LibraryFilter): Promise<{
    detail: { song: SongRow; details: VideoDetails | null } | null;
    revision: string;
  }>;
  videoDetails(id: string): Promise<VideoDetails | null>;
  /** Random songs from the catalog (getRandomSongs pull-forward). */
  randomSongs(opts: RandomSongOptions): Promise<SongRow[]>;
  randomSongs(size: number, folderId?: string): Promise<SongRow[]>;
  /** Paged catalog walk in a STABLE order (path) — for deterministic
   * wire-id resolution (OwnTone find-by-wire-int). */
  listSongs(opts: { offset: number; size: number }): Promise<SongRow[]>;
  /** All genres with song/album counts (getGenres). */
  listGenres(): Promise<GenreRow[]>;
  genresPage(opts: GenrePageOptions): Promise<{
    rows: GenreRow[];
    total: number;
    revision: string;
  }>;
  statistics(folderId?: LibraryFilter): Promise<{
    statistics: CatalogStatistics;
    revision: string;
  }>;
  /** Songs of one genre (getSongsByGenre). */
  songsByGenre(
    genre: string,
    opts: NameSortOptions & { size: number; offset: number; folderId?: string },
  ): Promise<SongRow[]>;
  songsForLyrics(
    query: { artist?: string; title?: string },
    limit: number,
  ): Promise<SongRow[]>;
  songForLyrics(
    query: { artist?: string; title?: string },
  ): Promise<SongRow | null>;
  coverSongPath(id: string): Promise<string | null>;
  /** A song's own source and album identity, without any album cover facts. */
  songCoverSources(ids: readonly string[]): Promise<CoverSources['songs']>;
  /** What the covers of these songs, their albums and these albums need. */
  coverSources(
    ids: { songs: readonly string[]; albums: readonly string[] },
  ): Promise<CoverSources>;
  albumSongPath(id: string): Promise<string | null>;
  /** Track directories first, then an eligible album-only root directory. */
  albumCoverDirectories(id: string): Promise<string[]>;
  /** Exclusive parent of every album directory, within exactly one library. */
  artistFolder(id: string): Promise<ArtistFolder | null>;
  /** The same for every artist who has one. */
  dedicatedArtistFolders(): Promise<Map<string, ArtistFolder>>;
  /** Dedicated artist directory first, then shared album directories. */
  artistFolders(id: string): Promise<ArtistPhotoFolder[]>;
  /** What the pictures of these artists need. */
  artistCoverSources(
    ids: readonly string[],
  ): Promise<Map<string, ArtistCoverSource>>;
}

/** Unknown artists have no entry. */
export interface ArtistCoverSource {
  /** In the order of `artistFolders`. */
  folders: ArtistPhotoFolder[];
  /** The first in the order of `albumsByArtist`. */
  firstAlbumId: string | null;
}

/** Unknown songs and albums have no entry. */
export interface CoverSources {
  songs: Map<string, { path: string; albumId: string | null }>;
  /** Directories in the order of `albumCoverDirectories`. */
  albums: Map<string, { songPath: string | null; directories: string[] }>;
}

const CONTENT_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
};

function suffixOf(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx === -1 ? '' : path.slice(idx + 1).toLowerCase();
}

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

/** Fixed digest algorithm, unlike a connection RNG or version-dependent hash(). */
function seededRankSql(id: string, seed?: string): string {
  if (seed === undefined || seed === '') {
    throw new TypeError('Random pages require a nonempty seed');
  }
  return `md5(${esc(seed)} || ':' || ${id})`;
}

interface SongSqlRow {
  picture_hash: string | null;
  metadata_json: string | null;
  id: string;
  path: string;
  library_id: string | null;
  library_path: string | null;
  title: string | null;
  file_name: string;
  album_id: string | null;
  album_name: string | null;
  album_folder_name: string | null;
  artist_id: string | null;
  artist_name: string | null;
  track: number | null;
  disc: number | null;
  duration_ms: number | bigint | null;
  size: number | bigint | null;
  genre: string | null;
  year: number | null;
  first_seen_ms: number | bigint | null;
  is_video: boolean | null;
}

function songOf(row: SongSqlRow): SongRow {
  const suffix = suffixOf(row.path);
  return {
    id: row.id,
    path: row.path,
    pictureHash: row.picture_hash,
    ...(row.metadata_json === null
      ? {}
      : { metadata: JSON.parse(row.metadata_json) }),
    libraryId: row.library_id,
    libraryPath: row.library_path,
    title: row.title,
    fileName: row.file_name,
    albumId: row.album_id,
    albumName: row.album_name,
    albumFolderName: row.album_folder_name,
    artistId: row.artist_id,
    artistName: row.artist_name,
    track: num(row.track),
    disc: num(row.disc),
    durationMs: num(row.duration_ms),
    size: num(row.size),
    genre: row.genre,
    year: num(row.year),
    firstSeenMs: num(row.first_seen_ms),
    isVideo: row.is_video ?? false,
    suffix,
    contentType: CONTENT_TYPES[suffix] ?? 'application/octet-stream',
  };
}

const SONG_FILE_NAME =
  `regexp_replace(regexp_extract(f.path, '[^/]+$'), '\\.[^.]*$', '')`;
const SONG_TITLE = `COALESCE(f.title, ${SONG_FILE_NAME})`;
const SONG_SELECT = `
  SELECT f.id, f.path, f.library_id, l.path AS library_path, f.title, ${SONG_FILE_NAME} AS file_name,
         f.album_id, al.name AS album_name, al.folder_name AS album_folder_name, f.artist_id,
         ar.name AS artist_name, f.track, f.disc, f.duration_ms, f.size,
         f.genre, f.year, f.is_video, f.picture_hash, epoch_ms(fi.first_seen_at) AS first_seen_ms,
         ${metadataSelect(songMetadataColumns, 'f')}
  FROM files f
  LEFT JOIN albums al ON al.id = f.album_id
  LEFT JOIN artists ar ON ar.id = f.artist_id
  LEFT JOIN libraries l ON l.id = f.library_id
  LEFT JOIN file_identity fi ON fi.id = f.id`;

/** Store-internal projection shared by bounded catalog and folder reads.
 * Call only with Queries from the current exclusive slot and store-built SQL. */
export async function catalogSongRows(
  q: Queries,
  tail: string,
  bindings?: string[],
): Promise<SongRow[]> {
  return (await q.all<SongSqlRow>(`${SONG_SELECT} ${tail}`, bindings)).map(
    songOf,
  );
}

interface AlbumSqlRow {
  metadata_json: string | null;
  id: string;
  name: string | null;
  album_artist_id: string | null;
  artist_name: string | null;
  artist_kind: ArtistKind;
  folder_name: string;
  song_count: number | bigint;
  duration_ms: number | bigint | null;
  year: number | bigint | null;
  created_ms: number | bigint | null;
}

function albumOf(row: AlbumSqlRow): AlbumRow {
  return {
    ...(row.metadata_json === null
      ? {}
      : { metadata: JSON.parse(row.metadata_json) }),
    id: row.id,
    name: row.name,
    artistId: row.album_artist_id,
    artistName: row.artist_name,
    artistKind: row.artist_kind,
    folderName: row.folder_name,
    songCount: Number(row.song_count),
    durationMs: Number(row.duration_ms ?? 0),
    year: num(row.year),
    createdAtMs: num(row.created_ms),
  };
}

// File eligibility has one owner for sync, browse pages and random sampling.
// Optional bounds are inclusive; SQL NULL comparisons do not invent a year.
type SongFilter = Omit<RandomSongOptions, 'size'>;

function songPredicates(opts: SongFilter): string[] {
  const predicates: string[] = [];
  if (opts.folderId !== undefined) {
    predicates.push(libraryPredicate('f.library_id', opts.folderId));
  }
  if (opts.genre !== undefined) {
    const genre = esc(opts.genre);
    // Keep matching the primary tag, including legacy rows without a list.
    predicates.push(
      `(f.genre = ${genre} OR list_contains(f.genres, ${genre}))`,
    );
  }
  if (opts.fromYear !== undefined) {
    predicates.push(`f.year >= ${opts.fromYear}`);
  }
  if (opts.toYear !== undefined) {
    predicates.push(`f.year <= ${opts.toYear}`);
  }
  return predicates;
}

interface AlbumQuery extends SongFilter {
  ratedBy?: string; // users.id
  listenAgg?: string; // users.id
  starredBy?: string; // users.id
  personalFilter?: PersonalFilter;
}

export type PersonalAlbumSort = 'starred' | 'highest' | 'frequent' | 'recent';

/** Both legacy and paged reads share personal eligibility and primary order.
 * The caller supplies its established secondary name policy. */
async function personalAlbums(
  q: Queries,
  sort: PersonalAlbumSort,
  username: string | undefined,
  name: string,
): Promise<{ query: AlbumQuery; order: string } | null> {
  if (username === undefined) return null;
  const userId = await userIdForName(q, username);
  if (userId === null) return null;
  switch (sort) {
    case 'starred':
      return {
        query: { starredBy: userId },
        order: 'MAX(st.last_starred) DESC',
      };
    case 'highest':
      return {
        query: { ratedBy: userId },
        order: `MAX(r.rating) DESC, ${name}`,
      };
    default:
      return {
        query: { listenAgg: userId },
        order: sort === 'frequent'
          ? `MAX(agg.play_count) DESC NULLS LAST, ${name}`
          : `MAX(agg.last_played) DESC NULLS LAST, ${name}`,
      };
  }
}

function albumSelect(q: AlbumQuery = {}, extra = ''): string {
  // Every track-derived fact (including eligibility and listen rank) reads
  // the same population. The unscoped view still includes trackless albums.
  const scope = songPredicates({ folderId: q.folderId });
  const files = scope.length ? 'scoped_files' : 'files';
  const withScope = scope.length
    ? `WITH ${files} AS (SELECT * FROM files f WHERE ${scope.join(' AND ')})`
    : '';
  const joins: string[] = [];
  if (q.starredBy !== undefined) {
    // Membership follows sequence, but legacy starred dates/order use the
    // maximum like timestamp in milliseconds, even for out-of-time-order history.
    joins.push(
      `JOIN (
         SELECT target_id,
                MAX(CASE WHEN action = 'star' THEN epoch_ms(occurred_at) END) AS last_starred
         FROM star_events WHERE user_id = ${esc(q.starredBy)}
         GROUP BY target_id
         HAVING arg_max(action, seq) = 'star' AND arg_max(target_type, seq) = 'album'
       ) st ON st.target_id = al.id`,
    );
  }
  if (q.ratedBy !== undefined) {
    joins.push(
      `JOIN ratings r ON r.target_id = al.id AND r.user_id = ${esc(q.ratedBy)}`,
    );
  }
  if (q.listenAgg !== undefined) {
    joins.push(
      `JOIN (
         SELECT f2.album_id AS album_id, COUNT(li.track_id) AS play_count,
                MAX(li.played_at) AS last_played
         FROM ${files} f2
         JOIN listens li ON li.track_id = f2.id
           AND li.user_id = ${esc(q.listenAgg)}
         GROUP BY f2.album_id
       ) agg ON agg.album_id = al.id`,
    );
  }
  // The range match and its sort key come from the same scoped tracks;
  // joining one match row per album leaves the overall album facts intact.
  const years = songPredicates({ fromYear: q.fromYear, toYear: q.toYear });
  if (years.length) {
    joins.push(`JOIN (
      SELECT f.album_id, MAX(f.year) AS matching_year
      FROM ${files} f WHERE ${years.join(' AND ')}
      GROUP BY f.album_id
    ) ym ON ym.album_id = al.id`);
  }
  // Genre and year can be satisfied by different tracks.
  const genres = songPredicates({ genre: q.genre });
  const predicates = personalPredicates('al.id', 'album', q.personalFilter);
  if (genres.length) {
    predicates.push(
      `EXISTS (SELECT 1 FROM ${files} f WHERE f.album_id = al.id AND ${
        genres.join(' AND ')
      })`,
    );
  }
  return `${withScope}
  SELECT ${extra} al.id, al.name, al.album_artist_id, al.artist_kind, al.folder_name, ar.name AS artist_name,
         COUNT(f.id) AS song_count, COALESCE(SUM(f.duration_ms), 0) AS duration_ms,
          MAX(f.year) AS year, epoch_ms(MIN(fi.first_seen_at)) AS created_ms,
          ${metadataSelect(albumMetadataColumns, 'al', true)}
  FROM albums al
  LEFT JOIN artists ar ON ar.id = al.album_artist_id
  ${scope.length ? 'JOIN' : 'LEFT JOIN'} ${files} f ON f.album_id = al.id
  LEFT JOIN file_identity fi ON fi.id = f.id
  ${joins.join('\n')}
  ${predicates.length ? `WHERE ${predicates.join(' AND ')}` : ''}
  GROUP BY al.id, al.name, al.album_artist_id, al.artist_kind, al.folder_name, ar.name`;
}

interface ArtistGroupSqlRow {
  kind: ArtistGroupRow['kind'];
  id: string | null;
  name: string | null;
  musicbrainz_id: string | null;
  sort_name: string | null;
  album_count: bigint;
}

function artistGroupOf(row: ArtistGroupSqlRow): ArtistGroupRow {
  return {
    kind: row.kind,
    id: row.id,
    name: row.name,
    musicBrainzId: row.musicbrainz_id,
    sortName: row.sort_name,
    albumCount: Number(row.album_count),
  };
}

async function withArtistRoles(
  q: Queries,
  artists: ArtistRow[],
): Promise<ArtistRow[]> {
  if (artists.length === 0) return artists;
  const found = await q.all<{ id: string; role: string }>(
    `SELECT id, role FROM catalog_artist_roles
     WHERE id IN (${artists.map(({ id }) => esc(id)).join(', ')})
     ORDER BY role`,
  );
  const byId = new Map<string, string[]>();
  for (const { id, role } of found) {
    const list = byId.get(id);
    if (list) list.push(role);
    else byId.set(id, [role]);
  }
  return artists.map((row) => ({ ...row, roles: byId.get(row.id) ?? [] }));
}

// Both root groups and details use the same scoped album population. Details
// additionally admit a performer present only on tracks, with zero memberships.
function artistGroups(folderId?: LibraryFilter, trackOnly = false): string {
  const scope = folderId === undefined
    ? ''
    : `AND ${libraryPredicate('f.library_id', folderId)}`;
  return `WITH eligible_albums AS (
    SELECT al.* FROM albums al WHERE EXISTS (
      SELECT 1 FROM files f WHERE f.album_id = al.id ${scope})
  )
  SELECT 'artist' AS kind, ar.id, ar.name, ar.musicbrainz_id,
    first(ar.sort_name) AS sort_name, COUNT(al.id) AS album_count
  FROM artists ar ${trackOnly ? 'LEFT JOIN' : 'JOIN'} eligible_albums al
    ON al.album_artist_id = ar.id
  ${
    trackOnly
      ? `WHERE EXISTS (
    SELECT 1 FROM files f LEFT JOIN albums a ON a.id = f.album_id
    WHERE (f.artist_id = ar.id OR a.album_artist_id = ar.id) ${scope})`
      : ''
  }
  GROUP BY ar.id, ar.name, ar.musicbrainz_id
  UNION ALL
  SELECT artist_kind AS kind, NULL AS id, NULL AS name,
    NULL AS musicbrainz_id, NULL AS sort_name, COUNT(*) AS album_count
  FROM eligible_albums WHERE album_artist_id IS NULL
    AND artist_kind IN ('various', 'unknown') GROUP BY artist_kind`;
}

function artistAlbumMembership(ref: ArtistGroupRef): string {
  return ref.kind === 'artist'
    ? `al.album_artist_id = ${esc(ref.id)}`
    : `al.album_artist_id IS NULL AND al.artist_kind = ${esc(ref.kind)}`;
}

function artistGroupPredicate(ref: ArtistGroupRef): string {
  return ref.kind === 'artist'
    ? `kind = 'artist' AND id = ${esc(ref.id)}`
    : `kind = ${esc(ref.kind)}`;
}

interface GenreSqlRow {
  genre: string;
  song_count: number | bigint;
  album_count: number | bigint;
}

function genreOf(row: GenreSqlRow): GenreRow {
  return {
    name: row.genre,
    songCount: Number(row.song_count),
    albumCount: Number(row.album_count),
  };
}

// A file contributes once to each genre matched by the song/album filters.
function genreSelect(folderId?: LibraryFilter): string {
  const predicates = songPredicates({ folderId });
  return `SELECT genre, COUNT(*) AS song_count,
    COUNT(DISTINCT album_id) AS album_count
    FROM (
      SELECT f.album_id, UNNEST(list_distinct(list_filter(
        list_prepend(f.genre, COALESCE(f.genres, [])),
        g -> g IS NOT NULL AND g <> ''
      ))) AS genre
      FROM files f
      ${predicates.length ? `WHERE ${predicates.join(' AND ')}` : ''}
    ) tagged_files
    GROUP BY genre`;
}

// Keep native totals/pages and legacy search on one matching contract. ILIKE
// intentionally retains the existing search3 pattern semantics (not FTS).
function searchPredicates(query: string, folderId?: LibraryFilter) {
  const like = `'%' || ${esc(query)} || '%'`;
  return {
    artist: `ar.name ILIKE ${like}`,
    album: `COALESCE(al.name, al.folder_name) ILIKE ${like}`,
    song: [`${SONG_TITLE} ILIKE ${like}`, ...songPredicates({ folderId })]
      .join(' AND '),
  };
}

/** A single SQL rank contract feeds both bounded pages and full index runs. */
function namePageKey(column: string, opts: NamePageOptions, tag?: string) {
  const text = sortKeySql(
    column,
    opts.ignoredArticles ?? (opts.natural ? [] : undefined),
    opts.sortTags ? tag : undefined,
  );
  const key = opts.natural ? naturalKeySql(text) : text;
  return {
    text,
    order: `${key} ${opts.descending ? 'DESC' : 'ASC'} NULLS LAST`,
  };
}

async function indexRuns(
  q: Queries,
  ranked: string,
): Promise<CatalogIndexEntry[]> {
  const rows = await q.all<{
    initial: string | null;
    kind: CatalogIndexEntry['kind'];
    start_position: bigint;
    count: bigint;
  }>(`WITH ranked AS (${ranked}), initials AS (
      SELECT substring(index_text, 1, 1) AS initial, index_kind AS kind, index_position FROM ranked
    ), boundaries AS (
      SELECT *, CASE WHEN row_number() OVER (ORDER BY index_position) = 1
        OR initial IS DISTINCT FROM lag(initial) OVER (ORDER BY index_position)
        OR kind IS DISTINCT FROM lag(kind) OVER (ORDER BY index_position)
        THEN 1 ELSE 0 END AS boundary FROM initials
    ), runs AS (
      SELECT *, sum(boundary) OVER (ORDER BY index_position) AS run FROM boundaries
    ) SELECT first(initial) AS initial, first(kind) AS kind,
      min(index_position) AS start_position, count(*) AS count FROM runs GROUP BY run ORDER BY start_position`);
  return rows.map((row) => ({
    initial: row.initial,
    kind: row.kind,
    offset: Number(row.start_position),
    count: Number(row.count),
  }));
}

// Prefer explicit artist lists; older rows still have the singular credits.
// An inferred primary artist is a track credit, not a tagged album owner.
const photoArtistCredits = `
  SELECT al.id AS album_id, al.library_id,
    coalesce(json_extract_string(credit, '$.id'), al.album_artist_id) AS artist_id,
    true AS album_artist
  FROM albums al
  LEFT JOIN UNNEST(json_extract(al.artist_details, '$.artists[*]')) AS c(credit) ON true
  WHERE al.artist_kind IS DISTINCT FROM 'shared'
  UNION ALL
  SELECT f.album_id, f.library_id,
    coalesce(json_extract_string(credit, '$.artist.id'), f.artist_id), false
  FROM files f
  LEFT JOIN LATERAL (
    SELECT credit FROM UNNEST(json_extract(f.tag_details, '$.credits[*]')) AS c(credit)
    WHERE json_extract_string(credit, '$.role') = 'artist'
  ) ON true`;

async function readArtistFolders(q: Queries) {
  const rows = await q.all<{
    root: string;
    libraryId: string;
    libraryPath: string;
    albumArtists: string;
    trackArtists: string;
  }>(`WITH credits AS (${photoArtistCredits})
      SELECT al.root_dir AS root, al.library_id AS libraryId, l.path AS libraryPath,
        to_json(coalesce(list(DISTINCT c.artist_id) FILTER (WHERE c.album_artist), []))::VARCHAR AS albumArtists,
        to_json(coalesce(list(DISTINCT c.artist_id) FILTER (WHERE NOT c.album_artist), []))::VARCHAR AS trackArtists
      FROM albums al JOIN libraries l ON l.id = al.library_id
      LEFT JOIN credits c ON c.album_id = al.id AND c.artist_id IS NOT NULL
      WHERE al.root_dir IS NOT NULL
      GROUP BY al.id, al.root_dir, al.library_id, l.path`);
  return rankArtistFolders(rows.map((row) => {
    const root = row.libraryPath.replace(/\/+$/, '') || '/';
    return {
      directory: row.root ? `${root.replace(/\/$/, '')}/${row.root}` : root,
      libraryId: row.libraryId,
      libraryPath: root,
      albumArtistIds: JSON.parse(row.albumArtists),
      trackArtistIds: JSON.parse(row.trackArtists),
    };
  }));
}

function catalogReads(
  q: Queries,
): Omit<
  CatalogReads,
  | 'artistFolder'
  | 'artistFolders'
  | 'artistCoverSources'
  | 'dedicatedArtistFolders'
> {
  async function searchPage<T>(
    select: string,
    order: string,
    { offset, limit }: { offset: number; limit: number },
    bindings?: (string | number)[],
  ) {
    const count = await q.all<{ total: bigint }>(
      `SELECT COUNT(*) AS total FROM (${select}) matches`,
      bindings,
    );
    const rows = await q.all<T>(
      `${select} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
      bindings,
    );
    return { rows, total: Number(count[0].total) };
  }

  function requireLibrary(folderId?: LibraryFilter) {
    return requireLibraries(q, folderId);
  }

  async function albumDetail(id: string, folderId?: LibraryFilter) {
    const albumRes = await q.all(
      `${albumSelect({ folderId })} HAVING al.id = ${esc(id)}`,
    );
    const albumRow = (albumRes as unknown as AlbumSqlRow[])[0];
    if (!albumRow) return null;
    const songRes = await q.all(
      `${SONG_SELECT} WHERE f.album_id = ${esc(id)}${
        folderId === undefined
          ? ''
          : ` AND ${libraryPredicate('f.library_id', folderId)}`
      } ORDER BY f.disc, f.track, f.path, f.id`,
    );
    return {
      album: albumOf(albumRow),
      songs: (songRes as unknown as SongSqlRow[]).map(songOf),
    };
  }

  async function artistGroup(ref: ArtistGroupRef, folderId?: LibraryFilter) {
    const rows = await q.all<ArtistGroupSqlRow>(
      `SELECT * FROM (${artistGroups(folderId, true)}) groups
        WHERE ${artistGroupPredicate(ref)}`,
    );
    return rows[0] ? artistGroupOf(rows[0]) : null;
  }

  async function songPage(opts: SongPageOptions, videosOnly = false) {
    if (opts.index && opts.sort !== 'name') {
      throw new LibraryError(
        'invalid_field',
        'Index requires name sort',
        'sort',
      );
    }
    await requireLibrary(opts.folderId);
    const predicates = songPredicates(opts);
    predicates.push(...personalPredicates('f.id', 'song', opts.personalFilter));
    if (videosOnly) predicates.push('f.is_video');
    const where = predicates.length === 0
      ? ''
      : ` WHERE ${predicates.join(' AND ')}`;
    const nameKey = namePageKey(
      SONG_TITLE,
      opts,
      'f.sort_title',
    );
    const name = nameKey.order;
    const direction = opts.descending ? 'DESC' : 'ASC';
    let order: string;
    switch (opts.sort) {
      case 'random':
        order = seededRankSql('f.id', opts.seed);
        break;
      case 'newest':
        order = `fi.first_seen_at ${
          opts.descending ? 'ASC' : 'DESC'
        } NULLS LAST`;
        break;
      case 'year':
        order = `f.year ${direction} NULLS LAST, ${name}`;
        break;
      case 'artist':
        order = `${
          namePageKey(
            'ar.name',
            opts,
            'f.artist_sort_name',
          ).order
        }, ${name}`;
        break;
      default:
        order = name;
    }
    const count = await q.all<{ total: bigint }>(
      `SELECT COUNT(*) AS total FROM files f${where}`,
    );
    const rows = await q.all<SongSqlRow>(
      `${SONG_SELECT}${where} ORDER BY ${order}, f.id LIMIT ${opts.limit} OFFSET ${opts.offset}`,
    );
    return {
      rows: rows.map(songOf),
      total: Number(count[0].total),
      ...(opts.index
        ? {
          index: await indexRuns(
            q,
            `SELECT ${nameKey.text} AS index_text,
        'text' AS index_kind, row_number() OVER (ORDER BY ${order}, f.id) - 1 AS index_position
        FROM files f LEFT JOIN file_identity fi ON fi.id = f.id${where}`,
          ),
        }
        : {}),
      revision: await catalogRevision(q),
    };
  }

  async function resolveArtist(
    id: string,
    all: boolean,
  ): Promise<ArtistRow | null> {
    const res = await q.all(
      `SELECT ar.id, ar.name, ar.musicbrainz_id, first(ar.sort_name) AS sort_name, COUNT(al.id) AS album_count
       FROM artists ar
       ${all ? 'LEFT JOIN' : 'JOIN'} albums al ON al.album_artist_id = ar.id
       WHERE ar.id = ${esc(id)}
       GROUP BY ar.id, ar.name, ar.musicbrainz_id`,
    );
    const row = (res as {
      id: string;
      name: string;
      musicbrainz_id: string | null;
      sort_name: string | null;
      album_count: number | bigint;
    }[])[0];
    if (!row) return null;
    const [artist] = await withArtistRoles(q, [{
      id: row.id,
      name: row.name,
      musicBrainzId: row.musicbrainz_id,
      ...(row.sort_name === null ? {} : { sortName: row.sort_name }),
      albumCount: Number(row.album_count),
    }]);
    return artist;
  }
  return {
    async artistsPage(opts) {
      await requireLibrary(opts.folderId);
      const predicates = personalPredicates(
        'id',
        'artist',
        opts.personalFilter,
      );
      const groups = `(${artistGroups(opts.folderId)}) groups`;
      const select = predicates.length
        ? `(SELECT * FROM ${groups} WHERE ${predicates.join(' AND ')}) groups`
        : groups;
      const count = await q.all<{ total: bigint }>(
        `SELECT COUNT(*) AS total FROM ${select}`,
      );
      const key = namePageKey(
        'name',
        opts,
        'sort_name',
      );
      const order = `${key.order}, kind, id`;
      const rows = await q.all<ArtistGroupSqlRow>(
        `SELECT * FROM ${select} ORDER BY ${order} LIMIT ${opts.limit} OFFSET ${opts.offset}`,
      );
      return {
        rows: rows.map(artistGroupOf),
        total: Number(count[0].total),
        ...(opts.index
          ? {
            index: await indexRuns(
              q,
              `SELECT ${key.text} AS index_text,
          CASE WHEN kind = 'artist' THEN 'text' ELSE kind END AS index_kind,
          row_number() OVER (ORDER BY ${order}) - 1 AS index_position FROM ${select}`,
            ),
          }
          : {}),
        revision: await catalogRevision(q),
      };
    },

    async getArtistSnapshot(ref, folderId) {
      await requireLibrary(folderId);
      return {
        artist: await artistGroup(ref, folderId),
        revision: await catalogRevision(q),
      };
    },

    async getArtistSongs(ref) {
      const artist = await artistGroup(ref);
      if (artist === null) return null;
      const albums = artistAlbumMembership(ref);
      const songs = await catalogSongRows(
        q,
        `WHERE (${albums}${
          ref.kind === 'artist' ? ` OR f.artist_id = ${esc(ref.id)}` : ''
        }) ORDER BY al.name, al.id, f.disc, f.track, f.path, f.id`,
      );
      return { artist, songs };
    },

    async artistAlbumsPage(ref, opts) {
      await requireLibrary(opts.folderId);
      const artist = await artistGroup(ref, opts.folderId);
      const membership = artistAlbumMembership(ref);
      const key = namePageKey(
        'COALESCE(al.name, al.folder_name)',
        opts,
        'first(al.sort_name)',
      );
      const order = `${key.order}, al.id`;
      const rows = artist === null ? [] : await q.all<AlbumSqlRow>(
        `${albumSelect({ folderId: opts.folderId })} HAVING ${membership}
          ORDER BY ${order} LIMIT ${opts.limit} OFFSET ${opts.offset}`,
      );
      return {
        artist,
        rows: rows.map(albumOf),
        total: artist?.albumCount ?? 0,
        ...(opts.index
          ? {
            index: artist === null ? [] : await indexRuns(
              q,
              `${
                albumSelect(
                  { folderId: opts.folderId },
                  `${key.text} AS index_text,
            'text' AS index_kind, row_number() OVER (ORDER BY ${order}) - 1 AS index_position,`,
                )
              }
            HAVING ${membership}`,
            ),
          }
          : {}),
        revision: await catalogRevision(q),
      };
    },

    async listArtists(folderId, opts = {}): Promise<ArtistRow[]> {
      const key = sortKeySql(
        'ar.name',
        opts.ignoredArticles ?? (opts.natural ? [] : undefined),
        opts.sortTags ? 'first(ar.sort_name)' : undefined,
      );
      const res = await q.all(
        `SELECT ar.id, ar.name, ar.musicbrainz_id, first(ar.sort_name) AS sort_name, COUNT(al.id) AS album_count, ${key} AS sort_key
         FROM artists ar
         JOIN albums al ON al.album_artist_id = ar.id
         WHERE 1 = 1 ${artistAlbumFolderFilter(folderId)}
         GROUP BY ar.id, ar.name, ar.musicbrainz_id
           ORDER BY ${
          opts.natural ? naturalKeySql('sort_key') : 'sort_key'
        }, ar.id`,
      );
      return withArtistRoles(
        q,
        (res as {
          id: string;
          name: string;
          musicbrainz_id: string | null;
          sort_name: string | null;
          album_count: number | bigint;
          sort_key: string;
        }[]).map((row) => ({
          id: row.id,
          name: row.name,
          musicBrainzId: row.musicbrainz_id,
          ...(row.sort_name === null ? {} : { sortName: row.sort_name }),
          albumCount: Number(row.album_count),
          ...(opts.ignoredArticles === undefined && !opts.sortTags &&
              !opts.natural
            ? {}
            : { sortKey: row.sort_key }),
        })),
      );
    },

    async getArtist(id) {
      return await resolveArtist(id, false);
    },

    async artistById(id) {
      return await resolveArtist(id, true);
    },
    async artistIds(folderId) {
      return (await q.all<{ id: string }>(
        `WITH credits AS (${photoArtistCredits})
        SELECT DISTINCT ar.id FROM credits c JOIN artists ar ON ar.id = c.artist_id
        ${folderId === undefined ? '' : `WHERE c.library_id = ${esc(folderId)}`}
        ORDER BY ar.id`,
      )).map((row) => row.id);
    },

    async albumsByArtist(artistId, opts = {}) {
      const res = await q.all(
        `${albumSelect()} HAVING al.album_artist_id = ${esc(artistId)}
         ORDER BY ${
          sortKeySql(
            'COALESCE(al.name, al.folder_name)',
            opts.ignoredArticles,
            opts.sortTags ? 'first(al.sort_name)' : undefined,
            opts.natural,
          )
        }, al.id`,
      );
      return (res as unknown as AlbumSqlRow[]).map(albumOf);
    },

    async albumsWithoutArtist(kind, opts = {}) {
      const res = await q.all(`${albumSelect({ folderId: opts.folderId })}
        HAVING al.album_artist_id IS NULL AND al.artist_kind = ${esc(kind)}
        ORDER BY ${
        sortKeySql(
          'COALESCE(al.name, al.folder_name)',
          opts.ignoredArticles,
          opts.sortTags ? 'first(al.sort_name)' : undefined,
          opts.natural,
        )
      }, al.id`);
      return (res as unknown as AlbumSqlRow[]).map(albumOf);
    },

    async listAlbums(opts) {
      const query: AlbumQuery = { folderId: opts.folderId };
      const albumKey = sortKeySql(
        'COALESCE(al.name, al.folder_name)',
        opts.ignoredArticles,
        opts.sortTags ? 'first(al.sort_name)' : undefined,
        opts.natural,
      );
      // These modes historically used a raw name as their secondary key, even
      // when callers supplied articles. Keep that contract unless a caller opts
      // into sort tags or natural ordering.
      const secondaryKey = opts.sortTags || opts.natural
        ? albumKey
        : 'COALESCE(al.name, al.folder_name)';
      let order: string;
      switch (opts.sort) {
        case 'random':
          order = 'ORDER BY RANDOM()';
          break;
        case 'newest':
          order = 'ORDER BY created_ms DESC NULLS LAST';
          break;
        case 'artist':
          order = `ORDER BY ${
            sortKeySql(
              'ar.name',
              opts.ignoredArticles,
              opts.sortTags ? 'first(ar.sort_name)' : undefined,
              opts.natural,
            )
          }, ${albumKey}`;
          break;
        case 'starred':
        case 'highest':
        case 'frequent':
        case 'recent': {
          const personal = await personalAlbums(
            q,
            opts.sort,
            opts.username,
            secondaryKey,
          );
          if (personal === null) return [];
          Object.assign(query, personal.query);
          order = `ORDER BY ${personal.order}`;
          break;
        }
        case 'genre':
          if (opts.genre === undefined) return [];
          query.genre = opts.genre;
          order = `ORDER BY ${secondaryKey}`;
          break;
        case 'year': {
          if (opts.fromYear === undefined || opts.toYear === undefined) {
            return [];
          }
          query.fromYear = Math.min(opts.fromYear, opts.toYear);
          query.toYear = Math.max(opts.fromYear, opts.toYear);
          // Subsonic: fromYear > toYear is a reverse chronological list.
          order = opts.fromYear > opts.toYear
            ? `ORDER BY MAX(ym.matching_year) DESC, ${secondaryKey}`
            : `ORDER BY MAX(ym.matching_year), ${secondaryKey}`;
          break;
        }
        default:
          order = `ORDER BY ${albumKey}`;
      }
      const res = await q.all(
        `${albumSelect(query)} ${order}${
          opts.sort === 'random' ? '' : ', al.id'
        }
         LIMIT ${opts.size} OFFSET ${opts.offset}`,
      );
      return (res as unknown as AlbumSqlRow[]).map(albumOf);
    },

    async albumsById(ids, opts) {
      if (ids.length === 0) return [];
      const res = await q.all(
        `${albumSelect({ folderId: opts.folderId })}
         HAVING al.id IN (${[...new Set(ids)].map(esc).join(', ')})
         ORDER BY al.id`,
      );
      return (res as unknown as AlbumSqlRow[]).map(albumOf);
    },

    getAlbum: (id) => albumDetail(id),

    async albumsPage(opts) {
      if (opts.index && opts.sort !== 'name') {
        throw new LibraryError(
          'invalid_field',
          'Index requires name sort',
          'sort',
        );
      }
      await requireLibrary(opts.folderId);
      const query: AlbumQuery = {
        folderId: opts.folderId,
        genre: opts.genre,
        fromYear: opts.fromYear,
        toYear: opts.toYear,
        personalFilter: opts.personalFilter,
      };
      const nameKey = namePageKey(
        'COALESCE(al.name, al.folder_name)',
        opts,
        'first(al.sort_name)',
      );
      const name = nameKey.order;
      const direction = opts.descending ? 'DESC' : 'ASC';
      let order: string;
      switch (opts.sort) {
        case 'starred':
        case 'highest':
        case 'frequent':
        case 'recent': {
          const personal = await personalAlbums(
            q,
            opts.sort,
            opts.username,
            name,
          );
          if (personal === null) {
            return { rows: [], total: 0, revision: await catalogRevision(q) };
          }
          Object.assign(query, personal.query);
          order = personal.order;
          break;
        }
        case 'random':
          order = seededRankSql('al.id', opts.seed);
          break;
        case 'newest':
          order = `created_ms ${opts.descending ? 'ASC' : 'DESC'} NULLS LAST`;
          break;
        case 'year':
          order = `MAX(f.year) ${direction} NULLS LAST, ${name}`;
          break;
        case 'artist':
          order = `${
            namePageKey(
              'ar.name',
              opts,
              'first(ar.sort_name)',
            ).order
          }, ${name}`;
          break;
        default:
          order = name;
      }
      const select = albumSelect(query);
      const count = await q.all<{ total: bigint }>(
        `SELECT COUNT(*) AS total FROM (${select}) eligible`,
      );
      const rows = await q.all<AlbumSqlRow>(
        `${select} ORDER BY ${order}, al.id LIMIT ${opts.limit} OFFSET ${opts.offset}`,
      );
      return {
        rows: rows.map(albumOf),
        total: Number(count[0].total),
        ...(opts.index
          ? {
            index: await indexRuns(
              q,
              albumSelect(
                query,
                `${nameKey.text} AS index_text, 'text' AS index_kind,
          row_number() OVER (ORDER BY ${order}, al.id) - 1 AS index_position,`,
              ),
            ),
          }
          : {}),
        revision: await catalogRevision(q),
      };
    },

    async getAlbumSnapshot(id, folderId) {
      await requireLibrary(folderId);
      return {
        detail: await albumDetail(id, folderId),
        revision: await catalogRevision(q),
      };
    },

    async getSong(id) {
      const [row] = await catalogSongRows(q, `WHERE f.id = ${esc(id)}`);
      return row ?? null;
    },

    async getSongSnapshot(id) {
      return {
        song: await catalogReads(q).getSong(id),
        revision: await catalogRevision(q),
      };
    },

    async songsSnapshot(ids) {
      // Like getSong, read the live files catalog, not historical identities.
      const rows = ids.length === 0 ? [] : await catalogSongRows(
        q,
        `WHERE f.id IN (${ids.map(() => '?').join(', ')})`,
        [...ids],
      );
      return { rows, revision: await catalogRevision(q) };
    },

    songsPage: (opts) => songPage(opts),
    videosPage: (opts) => songPage({ ...opts, sort: 'name' }, true),

    async getVideoSnapshot(id, folderId) {
      await requireLibrary(folderId);
      const rows = await q.all<SongSqlRow>(
        `${SONG_SELECT} WHERE f.id = ${esc(id)} AND f.is_video${
          folderId === undefined
            ? ''
            : ` AND ${libraryPredicate('f.library_id', folderId)}`
        }`,
      );
      return {
        detail: rows[0]
          ? {
            song: songOf(rows[0]),
            details: await catalogReads(q).videoDetails(id),
          }
          : null,
        revision: await catalogRevision(q),
      };
    },

    async searchPages(query, opts) {
      await requireLibrary(opts.folderId);
      const match = searchPredicates(query, opts.folderId);
      // Search real album artists, as search3 does; protocol placeholder labels
      // are not catalog names and cannot participate in name matching.
      const artists = `SELECT ar.* FROM (${artistGroups(opts.folderId)}) ar
        WHERE ${match.artist}`;
      const albums = `${albumSelect({ folderId: opts.folderId })}
        HAVING ${match.album}`;
      const songs = `${SONG_SELECT} WHERE ${match.song}`;
      const artistPage = await searchPage<ArtistGroupSqlRow>(
        artists,
        `${
          sortKeySql(
            'ar.name',
            opts.ignoredArticles,
            opts.sortTags ? 'ar.sort_name' : undefined,
            opts.natural,
          )
        }, ar.id`,
        opts.artists,
      );
      const albumPage = await searchPage<AlbumSqlRow>(
        albums,
        `${
          sortKeySql(
            'COALESCE(al.name, al.folder_name)',
            opts.ignoredArticles,
            opts.sortTags ? 'first(al.sort_name)' : undefined,
            opts.natural,
          )
        }, al.id`,
        opts.albums,
      );
      const songPage = await searchPage<SongSqlRow>(
        songs,
        `${
          sortKeySql(
            SONG_TITLE,
            opts.ignoredArticles,
            opts.sortTags ? 'f.sort_title' : undefined,
            opts.natural,
          )
        }, f.id`,
        opts.songs,
      );
      return {
        artists: { ...artistPage, rows: artistPage.rows.map(artistGroupOf) },
        albums: { ...albumPage, rows: albumPage.rows.map(albumOf) },
        songs: { ...songPage, rows: songPage.rows.map(songOf) },
        revision: await catalogRevision(q),
      };
    },

    async searchSongs(opts) {
      const fields = [
        ['ar.name', opts.artist],
        ['COALESCE(al.name, al.folder_name)', opts.album],
        [SONG_TITLE, opts.title],
      ] as const;
      const predicates = songPredicates({ folderId: opts.folderId });
      const bindings: (string | number)[] = [];
      const matches = (field: string, text: string) => {
        bindings.push(text);
        return `contains(lower(${field}), lower(?))`;
      };
      for (const [field, text] of fields) {
        if (text !== undefined) predicates.push(matches(field, text));
      }
      if (opts.text !== undefined) {
        const text = opts.text;
        const anyField = fields.map(([field]) => matches(field, text));
        predicates.push(`(${anyField.join(' OR ')})`);
      }
      if (opts.addedAfterMs !== undefined) {
        predicates.push('epoch_ms(fi.first_seen_at) > ?');
        bindings.push(opts.addedAfterMs);
      }
      const where = predicates.length
        ? `WHERE ${predicates.join(' AND ')}`
        : '';
      const { rows, total } = await searchPage<SongSqlRow>(
        `${SONG_SELECT} ${where}`,
        `${SONG_TITLE}, f.id`,
        opts,
        bindings.length ? bindings : undefined,
      );
      return { rows: rows.map(songOf), total };
    },

    async search3(query, opts) {
      const match = searchPredicates(query, opts.folderId);
      const artistRes = await q.all(
        `SELECT ar.id, ar.name, ar.musicbrainz_id, first(ar.sort_name) AS sort_name, COUNT(al.id) AS album_count
           FROM artists ar
           JOIN albums al ON al.album_artist_id = ar.id
            WHERE ${match.artist} ${artistAlbumFolderFilter(opts.folderId)}
           GROUP BY ar.id, ar.name, ar.musicbrainz_id
             ORDER BY ${
          sortKeySql(
            'ar.name',
            opts.ignoredArticles,
            opts.sortTags ? 'first(ar.sort_name)' : undefined,
            opts.natural,
          )
        }, ar.id
           LIMIT ${opts.artistCount} OFFSET ${opts.artistOffset}`,
      );
      const albumRes = await q.all(
        `${albumSelect({ folderId: opts.folderId })}
             HAVING ${match.album}
              ORDER BY ${
          sortKeySql(
            'COALESCE(al.name, al.folder_name)',
            opts.ignoredArticles,
            opts.sortTags ? 'first(al.sort_name)' : undefined,
            opts.natural,
          )
        }, al.id
           LIMIT ${opts.albumCount} OFFSET ${opts.albumOffset}`,
      );
      const songRes = await q.all(
        `${SONG_SELECT} WHERE ${match.song}
             ORDER BY ${
          sortKeySql(
            SONG_TITLE,
            opts.ignoredArticles,
            opts.sortTags ? 'f.sort_title' : undefined,
            opts.natural,
          )
        }, f.id
           LIMIT ${opts.songCount} OFFSET ${opts.songOffset}`,
      );
      return {
        artists: await withArtistRoles(
          q,
          (artistRes as {
            id: string;
            name: string;
            musicbrainz_id: string | null;
            sort_name: string | null;
            album_count: number | bigint;
          }[]).map((row) => ({
            id: row.id,
            name: row.name,
            musicBrainzId: row.musicbrainz_id,
            ...(row.sort_name === null ? {} : { sortName: row.sort_name }),
            albumCount: Number(row.album_count),
          })),
        ),
        albums: (albumRes as unknown as AlbumSqlRow[]).map(
          albumOf,
        ),
        songs: (songRes as unknown as SongSqlRow[]).map(songOf),
      };
    },

    async songPath(id) {
      const res = await q.all(
        `SELECT path FROM files WHERE id = ${esc(id)}`,
      );
      const row = (res as { path: string }[])[0];
      return row?.path ?? null;
    },

    async videoDetails(id) {
      const rows = await q.all(
        `SELECT video_details::VARCHAR AS details FROM files WHERE id = ${
          esc(id)
        } AND is_video`,
      );
      const row = (rows as { details: string | null }[])[0];
      return row?.details ? JSON.parse(row.details) : null;
    },

    async videos(folderId) {
      const res = await q.all(
        `${SONG_SELECT} WHERE f.is_video${
          folderId === undefined ? '' : ` AND f.library_id = ${esc(folderId)}`
        } ORDER BY f.path`,
      );
      return (res as unknown as SongSqlRow[]).map(songOf);
    },

    async randomSongs(input: RandomSongOptions | number, folderId?: string) {
      const opts = typeof input === 'number'
        ? { size: input, folderId }
        : input;
      const predicates = songPredicates(opts);
      const res = await q.all(
        `${SONG_SELECT}${
          predicates.length === 0 ? '' : ` WHERE ${predicates.join(' AND ')}`
        } ORDER BY RANDOM() LIMIT ${Math.trunc(opts.size)}`,
      );
      return (res as unknown as SongSqlRow[]).map(songOf);
    },

    async listSongs(opts) {
      const res = await q.all(
        `${SONG_SELECT} ORDER BY f.path, f.id
         LIMIT ${Math.trunc(opts.size)} OFFSET ${Math.trunc(opts.offset)}`,
      );
      return (res as unknown as SongSqlRow[]).map(songOf);
    },

    async listGenres(): Promise<GenreRow[]> {
      const rows = await q.all<GenreSqlRow>(
        `${genreSelect()} ORDER BY genre`,
      );
      return rows.map(genreOf);
    },

    async genresPage(opts) {
      await requireLibrary(opts.folderId);
      const select = genreSelect(opts.folderId);
      const count = await q.all<{ total: bigint }>(
        `SELECT COUNT(*) AS total FROM (${select}) genres`,
      );
      const rows = await q.all<GenreSqlRow>(
        `${select} ORDER BY ${
          sortKeySql('genre', opts.ignoredArticles, undefined, opts.natural)
        }, genre LIMIT ${opts.limit} OFFSET ${opts.offset}`,
      );
      return {
        rows: rows.map(genreOf),
        total: Number(count[0].total),
        revision: await catalogRevision(q),
      };
    },

    async statistics(folderId) {
      await requireLibrary(folderId);
      const predicates = songPredicates({ folderId });
      const rows = await q.all<{
        song_count: bigint;
        video_count: bigint;
        duration_ms: bigint;
        album_count: bigint;
        artist_count: bigint;
        browse_artist_count: bigint;
      }>(`WITH eligible_files AS (
        SELECT f.* FROM files f
        ${predicates.length ? `WHERE ${predicates.join(' AND ')}` : ''}
      ), credits AS (
        SELECT artist_id AS id FROM eligible_files
        UNION
        SELECT al.album_artist_id AS id FROM albums al
          JOIN eligible_files f ON f.album_id = al.id
      )
      SELECT COUNT(*) AS song_count,
        COUNT(*) FILTER (WHERE is_video) AS video_count,
        COALESCE(SUM(duration_ms), 0) AS duration_ms,
        COUNT(DISTINCT album_id) AS album_count,
        (SELECT COUNT(id) FROM credits) AS artist_count,
        (SELECT COUNT(*) FROM (${
        artistGroups(folderId)
      }) groups) AS browse_artist_count
      FROM eligible_files`);
      const row = rows[0];
      return {
        statistics: {
          songCount: Number(row.song_count),
          videoCount: Number(row.video_count),
          durationMs: Number(row.duration_ms),
          albumCount: Number(row.album_count),
          artistCount: Number(row.artist_count),
          browseArtistCount: Number(row.browse_artist_count),
        },
        revision: await catalogRevision(q),
      };
    },

    async songsByGenre(genre, opts) {
      const res = await q.all(
        `${SONG_SELECT}
         WHERE ${songPredicates({ ...opts, genre }).join(' AND ')}
          ORDER BY ${
          sortKeySql(
            SONG_TITLE,
            opts.ignoredArticles,
            opts.sortTags ? 'f.sort_title' : undefined,
            opts.natural,
          )
        }, f.id
         LIMIT ${opts.size} OFFSET ${opts.offset}`,
      );
      return (res as unknown as SongSqlRow[]).map(songOf);
    },

    async songsForLyrics(query, limit) {
      const wheres: string[] = [];
      if (query.artist !== undefined) {
        wheres.push(
          `(lower(ar.name) = lower(${
            esc(query.artist)
          }) OR EXISTS (SELECT 1 FROM artists aa WHERE aa.id = al.album_artist_id AND lower(aa.name) = lower(${
            esc(query.artist)
          })))`,
        );
      }
      if (query.title !== undefined) {
        // Equality treats % and _ literally: there is no SQL pattern to escape.
        wheres.push(`lower(f.title) = lower(${esc(query.title)})`);
      }
      if (wheres.length === 0) return [];
      const res = await q.all(
        `${SONG_SELECT} WHERE ${wheres.join(' AND ')}
         ORDER BY f.has_lyrics DESC, f.mtime DESC NULLS LAST, f.id LIMIT ${
          Math.max(0, Math.trunc(limit))
        }`,
      );
      return (res as unknown as SongSqlRow[]).map(songOf);
    },

    async songForLyrics(query) {
      return (await this.songsForLyrics(query, 1))[0] ?? null;
    },

    async coverSongPath(id) {
      const path = (await firstSongPaths(q, [id])).get(id);
      if (path !== undefined) return path;
      const [row] = await q.all<{ path: string }>(
        `SELECT path FROM files WHERE id = ${esc(id)}`,
      );
      return row?.path ?? null;
    },

    async songCoverSources(ids) {
      return new Map(
        ids.length === 0 ? [] : (await q.all<
          { id: string; path: string; albumId: string | null }
        >(
          `SELECT id, path, album_id AS albumId FROM files
           WHERE id IN (${ids.map(esc).join(', ')})`,
        )).map(({ id, ...song }) => [id, song]),
      );
    },

    async coverSources(ids) {
      const songs = await this.songCoverSources(ids.songs);
      const wanted = new Set(ids.albums);
      for (const { albumId } of songs.values()) {
        if (albumId !== null) wanted.add(albumId);
      }
      if (wanted.size === 0) return { songs, albums: new Map() };
      const known = (await q.all<{ id: string }>(
        `SELECT id FROM albums WHERE id IN (${
          [...wanted].map(esc).join(', ')
        })`,
      )).map((row) => row.id);
      const paths = await firstSongPaths(q, known);
      const directories = await coverDirectories(q, known);
      return {
        songs,
        albums: new Map(known.map((id) => [id, {
          songPath: paths.get(id) ?? null,
          directories: directories.get(id) ?? [],
        }])),
      };
    },

    async albumSongPath(id) {
      const res = await q.all(
        `SELECT path FROM files WHERE album_id = ${
          esc(id)
        } ORDER BY path LIMIT 1`,
      );
      const row = (res as { path: string }[])[0];
      return row?.path ?? null;
    },

    async albumCoverDirectories(id) {
      return (await coverDirectories(q, [id])).get(id) ?? [];
    },
  };
}

/** The first song in playing order of each album which has one. */
async function firstSongPaths(
  q: Queries,
  albumIds: readonly string[],
): Promise<Map<string, string>> {
  if (albumIds.length === 0) return new Map();
  const rows = await q.all<{ id: string; path: string }>(
    `SELECT album_id AS id, path FROM files
     WHERE album_id IN (${albumIds.map(esc).join(', ')})
     QUALIFY row_number() OVER (PARTITION BY album_id
       ORDER BY disc, track, path, id) = 1`,
  );
  return new Map(rows.map((row) => [row.id, row.path]));
}

/** Each known artist with the album which `albumsByArtist` lists first. */
function firstAlbums(q: Queries, artistIds: readonly string[]) {
  return q.all<{ id: string; albumId: string | null }>(
    `SELECT ar.id, al.id AS albumId
     FROM artists ar LEFT JOIN albums al ON al.album_artist_id = ar.id
     WHERE ar.id IN (${artistIds.map(esc).join(', ')})
     QUALIFY row_number() OVER (PARTITION BY ar.id
       ORDER BY ${sortKeySql('COALESCE(al.name, al.folder_name)')}, al.id) = 1`,
  );
}

/** Track directories first, then an eligible album-only root directory. */
async function coverDirectories(
  q: Queries,
  albumIds: readonly string[],
): Promise<Map<string, string[]>> {
  return albumIds.length === 0 ? new Map() : await findCoverDirectories(
    q,
    `WHERE al.id IN (${albumIds.map(esc).join(', ')})`,
  );
}

/** `eligible` spares the search of root directories which don't matter. */
async function findCoverDirectories(
  q: Queries,
  where = '',
  eligible: (directory: string) => boolean = () => true,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  const rows = await q.all<{
    id: string;
    dir: string;
    library_path: string;
    root_dir: string;
  }>(`SELECT DISTINCT al.id, regexp_replace(f.path, '/[^/]+$', '') AS dir,
             l.path AS library_path, al.root_dir
      FROM albums al JOIN files f ON f.album_id = al.id
      JOIN libraries l ON l.id = al.library_id
      ${where} ORDER BY al.id, dir`);
  const roots = new Map<string, string>();
  for (const [id, album] of Map.groupBy(rows, (row) => row.id)) {
    const dirs = album.map((row) => row.dir);
    result.set(id, dirs);
    const libraryPath = album[0].library_path.replace(/\/+$/, '');
    const root = album[0].root_dir;
    const albumDir = root === '' ? libraryPath : `${libraryPath}/${root}`;
    const merged = dirs.length > 1;
    if (
      !merged &&
      !isAlbumFolderHint(albumDir.slice(albumDir.lastIndexOf('/') + 1))
    ) continue;
    const candidate = merged
      ? albumDir
      : albumDir.slice(0, albumDir.lastIndexOf('/'));
    // A root fallback must belong solely to this album, never the library
    // root or an artist folder containing any other album's media.
    if (
      candidate === libraryPath || !candidate.startsWith(`${libraryPath}/`) ||
      dirs.includes(candidate) || !eligible(candidate)
    ) continue;
    roots.set(id, candidate);
  }
  if (roots.size === 0) return result;
  const shared = new Set(
    (await q.all<{ id: string }>(
      `SELECT DISTINCT root.id FROM (VALUES ${
        [...roots].map(([id, dir]) => `(${esc(id)}, ${esc(`${dir}/`)})`)
          .join(', ')
      }) root(id, prefix)
       JOIN files f ON starts_with(f.path, root.prefix)
         AND f.album_id IS DISTINCT FROM root.id`,
    )).map((row) => row.id),
  );
  for (const [id, dir] of roots) {
    if (!shared.has(id)) result.get(id)!.push(dir);
  }
  return result;
}

/** The picture files behind every album and artist. */
async function readPictureSources(q: Queries): Promise<PictureSources> {
  const covers = await pictureFolders(q, isCoverFile);
  const photos = await pictureFolders(q, isArtistFile);
  return {
    albums: covers.size
      ? pictureKeys(
        await findCoverDirectories(q, '', (dir) => covers.has(dir)),
        covers,
      )
      : new Map(),
    artists: photos.size
      ? pictureKeys(
        new Map(
          [...(await readArtistFolders(q)).photoFolders].map((
            [id, folders],
          ) => [id, folders.map(({ directory }) => directory)]),
        ),
        photos,
      )
      : new Map(),
  };
}

function createCatalogReadStore(engine: Engine): CatalogReads {
  let folderCache:
    | {
      revision: string;
      byArtist: Awaited<ReturnType<typeof readArtistFolders>>;
    }
    | undefined;
  async function foldersAtRevision(q: Queries) {
    const revision = await catalogRevision(q);
    if (folderCache?.revision !== revision) {
      folderCache = { revision, byArtist: await readArtistFolders(q) };
    }
    return folderCache.byArtist;
  }
  return {
    artistsPage: (opts) =>
      engine.exclusive((q) => catalogReads(q).artistsPage(opts)),
    getArtistSnapshot: (...args) =>
      engine.exclusive((q) => catalogReads(q).getArtistSnapshot(...args)),
    getArtistSongs: (ref) =>
      engine.exclusive((q) => catalogReads(q).getArtistSongs(ref)),
    artistAlbumsPage: (...args) =>
      engine.exclusive((q) => catalogReads(q).artistAlbumsPage(...args)),
    listArtists: (...args) =>
      engine.exclusive((q) => catalogReads(q).listArtists(...args)),
    getArtist: (id) => engine.exclusive((q) => catalogReads(q).getArtist(id)),
    artistById: (id) => engine.exclusive((q) => catalogReads(q).artistById(id)),
    artistIds: (folderId) =>
      engine.exclusive((q) => catalogReads(q).artistIds(folderId)),
    albumsByArtist: (...args) =>
      engine.exclusive((q) => catalogReads(q).albumsByArtist(...args)),
    albumsWithoutArtist: (...args) =>
      engine.exclusive((q) => catalogReads(q).albumsWithoutArtist(...args)),
    listAlbums: (opts) =>
      engine.exclusive((q) => catalogReads(q).listAlbums(opts)),
    albumsById: (...args) =>
      engine.exclusive((q) => catalogReads(q).albumsById(...args)),
    getAlbum: (id) => engine.exclusive((q) => catalogReads(q).getAlbum(id)),
    albumsPage: (opts) =>
      engine.exclusive((q) => catalogReads(q).albumsPage(opts)),
    getAlbumSnapshot: (...args) =>
      engine.exclusive((q) => catalogReads(q).getAlbumSnapshot(...args)),
    getSong: (id) => engine.exclusive((q) => catalogReads(q).getSong(id)),
    getSongSnapshot: (id) =>
      engine.exclusive((q) => catalogReads(q).getSongSnapshot(id)),
    songsSnapshot: (ids) =>
      engine.exclusive((q) => catalogReads(q).songsSnapshot(ids)),
    songsPage: (opts) =>
      engine.exclusive((q) => catalogReads(q).songsPage(opts)),
    videosPage: (opts) =>
      engine.exclusive((q) => catalogReads(q).videosPage(opts)),
    getVideoSnapshot: (id, folderId) =>
      engine.exclusive((q) => catalogReads(q).getVideoSnapshot(id, folderId)),
    search3: (...args) =>
      engine.exclusive((q) => catalogReads(q).search3(...args)),
    searchSongs: (opts) =>
      engine.exclusive((q) => catalogReads(q).searchSongs(opts)),
    searchPages: (...args) =>
      engine.exclusive((q) => catalogReads(q).searchPages(...args)),
    songPath: (id) => engine.exclusive((q) => catalogReads(q).songPath(id)),
    videos: (folderId) =>
      engine.exclusive((q) => catalogReads(q).videos(folderId)),
    videoDetails: (id) =>
      engine.exclusive((q) => catalogReads(q).videoDetails(id)),
    randomSongs: (input: RandomSongOptions | number, folderId?: string) =>
      engine.exclusive((q) =>
        catalogReads(q).randomSongs(
          typeof input === 'number' ? { size: input, folderId } : input,
        )
      ),
    listSongs: (opts) =>
      engine.exclusive((q) => catalogReads(q).listSongs(opts)),
    listGenres: () => engine.exclusive((q) => catalogReads(q).listGenres()),
    genresPage: (opts) =>
      engine.exclusive((q) => catalogReads(q).genresPage(opts)),
    statistics: (folderId) =>
      engine.exclusive((q) => catalogReads(q).statistics(folderId)),
    songsByGenre: (...args) =>
      engine.exclusive((q) => catalogReads(q).songsByGenre(...args)),
    songsForLyrics: (query, limit) =>
      engine.exclusive((q) => catalogReads(q).songsForLyrics(query, limit)),
    songForLyrics: (query) =>
      engine.exclusive((q) => catalogReads(q).songForLyrics(query)),
    coverSongPath: (id) =>
      engine.exclusive((q) => catalogReads(q).coverSongPath(id)),
    songCoverSources: (ids) =>
      engine.exclusive((q) => catalogReads(q).songCoverSources(ids)),
    coverSources: (ids) =>
      engine.exclusive((q) => catalogReads(q).coverSources(ids)),
    albumSongPath: (id) =>
      engine.exclusive((q) => catalogReads(q).albumSongPath(id)),
    albumCoverDirectories: (id) =>
      engine.exclusive((q) => catalogReads(q).albumCoverDirectories(id)),
    artistFolder: (id) =>
      engine.exclusive(async (q) => {
        const folder = (await foldersAtRevision(q)).dedicated.get(id);
        return folder
          ? { directory: folder.directory, libraryId: folder.libraryId }
          : null;
      }),
    dedicatedArtistFolders: () =>
      engine.exclusive(async (q) =>
        new Map(
          [...(await foldersAtRevision(q)).dedicated].map((
            [id, { directory, libraryId }],
          ) => [id, { directory, libraryId }]),
        )
      ),
    artistFolders: (id) =>
      engine.exclusive(async (q) => {
        const folders = (await foldersAtRevision(q)).photoFolders.get(id);
        return folders?.map((folder) => ({ ...folder })) ?? [];
      }),
    artistCoverSources: (ids) => {
      if (ids.length === 0) return Promise.resolve(new Map());
      return engine.exclusive(async (q) => {
        const { photoFolders } = await foldersAtRevision(q);
        return new Map(
          (await firstAlbums(q, ids)).map(({ id, albumId }) => [id, {
            folders: photoFolders.get(id)?.map((f) => ({ ...f })) ?? [],
            firstAlbumId: albumId,
          }]),
        );
      });
    },
  };
}

export interface LibraryRow {
  id: string;
  name: string;
  path: string;
  available: boolean;
}

export interface DuplicateGroup {
  fingerprint: string;
  files: { id: string; libraryId: string; relPath: string }[];
}

export interface FileEvent {
  seq: number;
  occurredAtMs: number;
  /** `moved`: Melofon gave the file this name itself. */
  kind: 'linked' | 'ambiguous' | 'audio_changed' | 'moved';
  fileId: string;
  fingerprint: string | null;
  fromLibraryId: string | null;
  fromPath: string | null;
  toLibraryId: string | null;
  toPath: string | null;
  candidates: string[];
}

export interface CatalogFileStat {
  size: number | null;
  mtime_ms: number | null;
  dev: number | null;
  ino: number | null;
}

export interface CatalogIdentity extends CatalogFileStat {
  id: string;
  library_id: string;
  rel_path: string;
  fingerprint: string | null;
  fingerprint_scanned: boolean;
  pcm_md5: string | null;
  album_id: string | null;
}

export interface CatalogFile {
  /** Complete file-owned acquisition cache. Absent on pre-cache installs. */
  scanFacts?: {
    pictures: Omit<LocalVersion, 'origin'>[];
    embeddedLyrics: LyricsSource[];
    /** The limit under which they were read. Older rows don't tell. */
    lyricsBytes?: number;
  };
  albumInput?: Omit<AlbumInput, 'songId'>;
  video?: VideoDetails;
  pictureHash?: string | null;
  metadata?: SongMetadata;
  id: string;
  path: string;
  rel: string;
  libraryId: string;
  stat: CatalogFileStat;
  fingerprint: string | null;
  fingerprintScanned: boolean;
  pcmMd5: string | null;
  title: string | null;
  albumId: string | null;
  artistId: string | null;
  track: number | null;
  disc: number | null;
  durationMs: number | null;
  genre: string | null;
  year: number | null;
  isVideo: boolean;
  hasLyrics?: boolean;
}

export interface CatalogEvent {
  kind: FileEvent['kind'];
  file: CatalogFile;
  from?: CatalogIdentity;
  candidates?: string[];
}

export interface CatalogSnapshot {
  coverage?: ScanCoverage;
  /** Cover and artist picture files which the scan saw. */
  pictures?: PictureFile[];
  scanResult?: ScanResult;
  /** Retained rows participate in album grouping but are never re-indexed. */
  preserved?: { id: string; albumId: string | null }[];
  sources?: { id: string; path: string }[];
  artists: {
    id: string;
    name: string;
    musicBrainzId?: string | null;
    sortName?: string | null;
  }[];
  albums: (Album & { metadata?: AlbumMetadata })[];
  albumIdentities: AlbumIdentity[];
  albumEvents: AlbumEvent[];
  files: CatalogFile[];
  events: CatalogEvent[];
  retainedIds: string[];
}

/** What was published. */
export interface CatalogReceipt {
  /** Libraries whose availability changed. */
  libraries: string[];
  changes: CatalogChanges;
}

/** A song's file as the catalog knows it, and what the scan found in it. */
export interface SongFileFacts {
  id: string;
  albumId: string | null;
  path: string;
  size: number | null;
  mtimeMs: number | null;
  hasPicture: boolean;
  /** Embedded or beside the file. */
  hasLyrics: boolean;
  hasEmbeddedLyrics: boolean;
  /** False for rows from before the scan kept these facts. */
  scanned: boolean;
}

/** Songs staged by one statement. A larger library is staged in several slots,
 * so that other requests are answered in between. */
const STAGED_SONGS = 2000;
/** The temporary tables of one publication. */
interface Staged {
  files: string;
  identities: string;
}

/** Every fact of a song's row. The columns left out are NULL or their default,
 * as for a new song. */
function fileRow(file: CatalogFile): Row {
  const json = (value: unknown) => value ? JSON.stringify(value) : null;
  return {
    id: file.id,
    path: file.path,
    library_id: file.libraryId,
    mtime: file.stat.mtime_ms,
    size: file.stat.size,
    title: file.title,
    album_id: file.albumId,
    artist_id: file.artistId,
    track: file.track,
    disc: file.disc,
    duration_ms: file.durationMs,
    genre: file.genre,
    year: file.year,
    is_video: file.isVideo,
    has_lyrics: file.hasLyrics ?? false,
    picture_hash: file.pictureHash,
    album_input: json(file.albumInput),
    scan_facts: json(file.scanFacts),
    video_details: json(file.video),
    ...metadataRow('files', file.metadata),
  };
}

/** What an identity remembers of its file. When it was seen is not part of it. */
function identityRow(file: CatalogFile): Row & { id: string } {
  return {
    id: file.id,
    library_id: file.libraryId,
    rel_path: file.rel,
    size: file.stat.size,
    mtime_ms: file.stat.mtime_ms,
    dev: file.stat.dev,
    ino: file.stat.ino,
    fingerprint: file.fingerprint,
    fingerprint_scanned: file.fingerprintScanned,
    pcm_md5: file.pcmMd5,
    album_id: file.albumId,
  };
}
const identityColumns = Object.keys(
  identityRow({ stat: {} } as unknown as CatalogFile),
);

/** Put songs where the publication can compare them with the catalog. */
async function stageSongs(
  q: Queries,
  staged: Staged,
  files: readonly CatalogFile[],
  first: boolean,
) {
  const sets = await rowSets(q, ['files', 'file_identity']);
  if (first) {
    await sets.stage(staged.files, 'files');
    await sets.stage(staged.identities, 'file_identity', identityColumns);
  }
  await sets.fill(staged.files, 'files', files.map(fileRow));
  await sets.fill(staged.identities, 'file_identity', files.map(identityRow));
}

async function dropStagedSongs(q: Queries, staged: Staged) {
  for (const name of Object.values(staged)) {
    await q.run(`DROP TABLE IF EXISTS ${name}`);
  }
}

/** Publish the staged songs and everything grouped from them. Only rows which
 * differ are written; an unchanged song is confirmed together with the rest. */
async function publishCatalog(
  q: Queries,
  staged: Staged,
  snapshot: CatalogSnapshot,
): Promise<void> {
  const { events } = snapshot;
  const sets = await rowSets(q, [
    'files',
    'file_events',
    'album_identity',
    'album_events',
    'artists',
    'albums',
  ]);
  const affected = snapshot.coverage
    ? (await q.all<{ id: string; library_id: string; rel_path: string }>(
      `SELECT id, library_id, rel_path FROM file_identity
       UNION ALL
       SELECT f.id, f.library_id, substring(f.path, length(rtrim(l.path, '/')) + 2) AS rel_path
       FROM files f JOIN libraries l ON l.id = f.library_id
       WHERE NOT EXISTS (SELECT 1 FROM file_identity fi WHERE fi.id = f.id)`,
    ))
      .filter((r) => covered(snapshot.coverage!, r.library_id, r.rel_path)).map(
        (r) => r.id,
      )
    : null;
  const inScope = affected ? `id IN (${idSet(affected)})` : 'true';
  await q.run(
    `UPDATE file_identity SET present = false WHERE present AND ${inScope}
      AND id NOT IN (SELECT id FROM ${staged.identities})`,
  );
  await sets.update(
    staged.identities,
    'file_identity',
    identityColumns.filter((column) => column !== 'id'),
  );
  await q.run(`UPDATE file_identity SET present = true, last_seen_at = now()
    WHERE id IN (SELECT id FROM ${staged.identities})`);
  // An identity which the scan did not know of is refused, not taken over.
  await q.run(
    `INSERT INTO file_identity
    BY NAME SELECT *, true AS present, now() AS first_seen_at,
      now() AS last_seen_at FROM ${staged.identities}
    WHERE id NOT IN (${idSet(snapshot.retainedIds)})`,
  );
  await sets.append(
    'file_events',
    events.map((event) => ({
      kind: event.kind,
      file_id: event.file.id,
      fingerprint: event.file.fingerprint,
      from_library_id: event.from?.library_id,
      from_path: event.from?.rel_path,
      to_library_id: event.file.libraryId,
      to_path: event.file.rel,
      candidates: event.candidates ?? [],
    })),
    { occurred_at: 'now()' },
  );

  // Grouping includes retained songs, so only absent albums lose presence.
  await q.run(
    `UPDATE album_identity SET present = false
    WHERE present AND id NOT IN (${
      idSet(snapshot.albumIdentities.map((row) => row.id))
    })`,
  );
  await sets.upsert(
    'album_identity',
    lastById(snapshot.albumIdentities).map((row) => ({
      id: row.id,
      library_id: row.libraryId,
      root_dir: row.rootDir,
      present: true,
    })),
  );
  await sets.append(
    'album_events',
    snapshot.albumEvents.map((event) => ({
      kind: event.kind,
      album_id: event.albumId,
      from_library_id: event.from?.libraryId,
      from_root: event.from?.rootDir,
      to_library_id: event.to?.libraryId,
      to_root: event.to?.rootDir,
      candidates: event.candidates ?? [],
    })),
    { at: 'now()' },
  );
  // A changed song is taken out and put back, since two songs may have changed
  // places. Whole rows are compared, so no column can be left out.
  await q.run(
    `DELETE FROM files
    WHERE (${inScope} OR id IN (SELECT id FROM ${staged.files}))
      AND NOT EXISTS (SELECT 1 FROM ${staged.files} staged
        WHERE staged.id = files.id AND staged IS NOT DISTINCT FROM files)`,
  );
  await q.run(
    `DELETE FROM albums WHERE id NOT IN (${
      idSet(snapshot.albums.map((album) => album.id))
    })`,
  );
  await sets.upsert(
    'artists',
    lastById(snapshot.artists).map((artist) => ({
      id: artist.id,
      name: artist.name,
      musicbrainz_id: artist.musicBrainzId,
      sort_name: artist.sortName,
    })),
  );
  await sets.upsert(
    'albums',
    lastById(snapshot.albums).map((album) => ({
      id: album.id,
      name: album.name,
      album_artist_id: album.albumArtistId,
      artist_kind: album.artistKind,
      library_id: album.libraryId,
      root_dir: album.rootDir,
      folder_name: album.folderName,
      ...(album.metadata ? metadataRow('albums', album.metadata) : {}),
    })),
  );
  await q.run(`INSERT INTO files SELECT * FROM ${staged.files}
    WHERE id NOT IN (SELECT id FROM files)`);
  if (snapshot.preserved?.length) {
    const columns = ['id', 'album_id'];
    await sets.stage('preserved_albums', 'files', columns);
    await sets.fill(
      'preserved_albums',
      'files',
      snapshot.preserved.map(({ id, albumId }) => ({ id, album_id: albumId })),
    );
    for (const table of ['files', 'file_identity']) {
      await sets.update('preserved_albums', table, ['album_id']);
    }
    await q.run('DROP TABLE preserved_albums');
  }
  await pruneArtists(q);
}

/** A later entry replaces an earlier one with the same id. */
const lastById = <T extends { id: string }>(rows: readonly T[]): T[] => [
  ...new Map(rows.map((row) => [row.id, row])).values(),
];

async function pruneArtists(q: Queries): Promise<void> {
  await q.run(`DELETE FROM artists ar WHERE NOT EXISTS (
    SELECT 1 FROM catalog_artist_roles cr WHERE cr.id = ar.id)`);
}

async function checkLibraryPath(q: Queries, path: string, id?: string) {
  const libraries = await q.all<LibraryRow>(
    'SELECT id, name, path FROM libraries',
  );
  for (const row of libraries) {
    if (row.id === id) continue;
    if (row.path === path) {
      throw new LibraryError(
        'path_duplicate',
        'Library path is already configured',
      );
    }
    const within = (child: string, parent: string) =>
      child.startsWith(parent === '/' ? '/' : `${parent}/`);
    if (within(path, row.path) || within(row.path, path)) {
      throw new LibraryError('path_overlaps', 'Library paths must not overlap');
    }
  }
}

function libraries(q: Queries): Promise<LibraryRow[]> {
  return q.all<LibraryRow>(
    'SELECT l.id, l.name, l.path, COALESCE(s.available, true) AS available FROM libraries l LEFT JOIN scan_libraries s ON s.library_id = l.id ORDER BY l.name, l.id',
  );
}

/** A file which Melofon itself gave another name, relative to the library. */
export interface MovedCatalogFile {
  libraryId: string;
  /** The library's folder when the file moved. */
  libraryPath: string;
  /** The song, or the one whose lyrics it holds. Pictures have none. */
  songId: string | null;
  kind: 'song' | 'lyrics' | 'picture';
  from: string;
  to: string;
}

/** A song's file as the catalog knows it. */
export interface KnownFile {
  id: string;
  dev: number | null;
  ino: number | null;
  size: number | null;
  mtimeMs: number | null;
  /** Of its sound, without any tags. */
  fingerprint: string | null;
}

/** A place that a song had before it vanished. Scans know a returning file by
 * its place, but two songs can't share one. */
const formerPlace = (id: string, path: string) =>
  `.melofon/former/${id}/${path}`;

/** The song keeps its ID, and with it everything people have attached to it. */
async function moveSong(
  q: Queries,
  { libraryId, libraryPath, songId, from, to }: MovedCatalogFile,
) {
  const id = esc(songId!);
  const root = libraryPath.replace(/\/+$/, '');
  const others = await q.all<{ id: string; present: boolean }>(
    `SELECT id, present FROM file_identity
    WHERE library_id = ? AND rel_path = ? AND id <> ?`,
    [libraryId, to, songId!],
  );
  for (const other of others) {
    if (other.present) throw new Error('Another song is known at this place');
    await q.run(
      `UPDATE file_identity SET rel_path = ${esc(formerPlace(other.id, to))}
      WHERE id = ${esc(other.id)}`,
    );
  }
  await q.run(`UPDATE file_identity SET rel_path = ${esc(to)}
    WHERE id = ${id} AND library_id = ${esc(libraryId)}
      AND rel_path = ${esc(from)}`);
  await q.run(`UPDATE files SET path = ${esc(`${root}/${to}`)},
      album_input = json_merge_patch(album_input, ${
    esc(JSON.stringify({ rel: to }))
  }::JSON)
    WHERE id = ${id} AND path = ${esc(`${root}/${from}`)}`);
  await (await rowSets(q, ['file_events'])).append('file_events', [{
    kind: 'moved',
    file_id: songId,
    from_library_id: libraryId,
    from_path: from,
    to_library_id: libraryId,
    to_path: to,
    candidates: [],
  }], { occurred_at: 'now()' });
}

export function createCatalogStore(
  engine: Engine,
  clientQueues?: Pick<
    ReturnType<typeof createClientQueueStore>,
    'trackVisibilityIn'
  >,
  lookups?: Pick<
    ReturnType<typeof createLookupsStore>,
    'lookAtIn' | 'lookAtAllIn' | 'lookAtScannedIn' | 'lookAtLibraryIn'
  >,
) {
  function trackVisibility(q: Queries, change: () => Promise<void>) {
    const playlists = () => trackPlaylistVisibility(q, change);
    return clientQueues
      ? clientQueues.trackVisibilityIn(q, playlists)
      : playlists();
  }
  let publications = 0;
  const renames = createRenames();
  /** The pictures after the last write, while the catalog is still the same. */
  let pictures: { revision: string; sources: PictureSources } | undefined;
  /** Runs a catalog write, and leaves its changes to the lookups. */
  async function trackChanges(
    q: Queries,
    change: () => Promise<void>,
    read?: string,
  ) {
    let latest: PictureSources | undefined;
    const known = pictures?.revision === await catalogRevision(q)
      ? pictures.sources
      : undefined;
    const changes = await trackCatalogChanges(q, async () => {
      latest = latest === undefined && known || await readPictureSources(q);
      return latest;
    }, change);
    await advanceCatalogRevision(q);
    const revision = await catalogRevision(q);
    q.afterCommit(() => pictures = { revision, sources: latest! });
    await lookups?.lookAtIn(q, changes, read);
    return changes;
  }
  return {
    ...createCatalogReadStore(engine),
    /** The albums which exist and have songs, in the shape of `getAlbum`. */
    albumDetails(
      ids: readonly string[],
    ): Promise<{ album: AlbumRow; songs: SongRow[] }[]> {
      if (!ids.length) return Promise.resolve([]);
      return engine.exclusive(async (q) => {
        const albums = await q.all(
          `${albumSelect()} HAVING al.id IN (${idSet(ids)})`,
        ) as unknown as AlbumSqlRow[];
        const songs = Map.groupBy(
          await catalogSongRows(
            q,
            `WHERE f.album_id IN (${idSet(ids)})
            ORDER BY f.disc, f.track, f.path, f.id`,
          ),
          (song) => song.albumId,
        );
        return albums.map(albumOf).flatMap((album) => {
          const own = songs.get(album.id);
          return own ? [{ album, songs: own }] : [];
        });
      });
    },
    /** Known artists with the names of their albums as `albumsByArtist` orders
     * them. */
    artistDetails(ids: readonly string[]): Promise<
      Map<string, {
        name: string;
        musicBrainzId: string | null;
        albums: string[];
      }>
    > {
      if (!ids.length) return Promise.resolve(new Map());
      return engine.exclusive(async (q) => {
        const artists = await q.all<
          { id: string; name: string; musicBrainzId: string | null }
        >(
          `SELECT id, name, musicbrainz_id AS "musicBrainzId" FROM artists
          WHERE id IN (${idSet(ids)})`,
        );
        const albums = Map.groupBy(
          await q.all<{ artistId: string; name: string }>(
            `SELECT album_artist_id AS "artistId", name FROM albums
            WHERE name IS NOT NULL AND album_artist_id IN (${idSet(ids)})
            ORDER BY name, id`,
          ),
          (album) => album.artistId,
        );
        return new Map(artists.map(({ id, ...artist }) => [id, {
          ...artist,
          albums: (albums.get(id) ?? []).map((album) => album.name),
        }]));
      });
    },
    /** Someone relied on these picture files. A scan which doesn't find them
     * any more has to tell, also if none has seen them yet. One may just have
     * told nothing: then whatever relied on them is looked at once more. */
    async rememberPictures(
      files: readonly { path: string; signature: string }[],
      relied: Partial<CatalogChanges> = {},
    ): Promise<void> {
      if (!files.length) return;
      await atomic(engine, async (q) => {
        const added = await addPictures(q, files);
        if (!added) return;
        pictures = undefined;
        await lookups?.lookAtIn(q, relied);
      });
    },
    /** The same for songs whose lyrics no scan has seen yet. */
    async rememberLyrics(songIds: readonly string[]): Promise<void> {
      if (!songIds.length) return;
      await atomic(engine, async (q) => {
        await q.run(
          `UPDATE files SET has_lyrics = true WHERE id IN (${idSet(songIds)})`,
        );
        await lookups?.lookAtIn(q, { songs: [...songIds] });
        await advanceCatalogRevision(q);
      });
    },
    /** Which of these are artists of a song or an album, as `artistIds` lists
     * them. Composers and others in the credits are not. */
    performers(ids: readonly string[]): Promise<string[]> {
      if (!ids.length) return Promise.resolve([]);
      return engine.exclusive(async (q) =>
        (await q.all<{ id: string }>(
          `WITH credits AS (${photoArtistCredits})
          SELECT DISTINCT artist_id AS id FROM credits
          WHERE artist_id IN (${idSet(ids)}) ORDER BY id`,
        )).map((row) => row.id)
      );
    },
    /** The files of these songs and of the songs of these albums. */
    songFileFacts(
      { songs = [], albums = [] }: {
        songs?: readonly string[];
        albums?: readonly string[];
      },
    ): Promise<SongFileFacts[]> {
      if (!songs.length && !albums.length) return Promise.resolve([]);
      return engine.exclusive((q) =>
        q.all<SongFileFacts>(
          `SELECT id, album_id AS "albumId", path, size, mtime AS "mtimeMs",
            picture_hash IS NOT NULL AS "hasPicture",
            coalesce(has_lyrics, false) AS "hasLyrics",
            coalesce(json_array_length(scan_facts, '$.embeddedLyrics'), 0) > 0
              AS "hasEmbeddedLyrics",
            scan_facts IS NOT NULL AS scanned
          FROM files WHERE id IN (${idSet(songs)})
            OR album_id IN (${idSet(albums)}) ORDER BY id`,
        )
      );
    },
    scanFilesSnapshot(): Promise<CatalogFile[]> {
      return engine.exclusive(async (q) => {
        const rows = await q.all<
          SongSqlRow & {
            rel_path: string;
            fingerprint: string | null;
            fingerprint_scanned: boolean;
            pcm_md5: string | null;
            mtime: number | null;
            dev: number | null;
            ino: number | null;
            album_input: string | null;
            scan_facts: string | null;
            video_details: string | null;
            artist_kind: ArtistKind;
            album_artist_name: string | null;
            has_lyrics: boolean;
          }
        >(`${
          SONG_SELECT.replace(
            'SELECT f.id,',
            `SELECT fi.rel_path, fi.fingerprint, fi.pcm_md5, f.mtime, fi.dev, fi.ino,
          COALESCE(fi.fingerprint_scanned, fi.fingerprint IS NOT NULL) AS fingerprint_scanned,
          f.album_input::VARCHAR AS album_input, f.scan_facts::VARCHAR AS scan_facts,
          f.video_details::VARCHAR AS video_details, f.has_lyrics, al.artist_kind,
          (SELECT name FROM artists WHERE id = al.album_artist_id) AS album_artist_name, f.id,`,
          )
        }`);
        return rows.map((row) => {
          const song = songOf(row);
          const libraryId = row.library_id!;
          const rel = row.rel_path ??
            row.path.slice((row.library_path?.length ?? 0) + 1);
          return {
            id: row.id,
            path: row.path,
            rel,
            libraryId,
            stat: {
              size: num(row.size),
              mtime_ms: num(row.mtime),
              dev: num(row.dev),
              ino: num(row.ino),
            },
            fingerprint: row.fingerprint,
            fingerprintScanned: row.fingerprint_scanned,
            pcmMd5: row.pcm_md5,
            title: row.title,
            albumId: row.album_id,
            artistId: row.artist_id,
            track: num(row.track),
            disc: num(row.disc),
            durationMs: num(row.duration_ms),
            genre: row.genre,
            year: num(row.year),
            isVideo: row.is_video ?? false,
            ...(row.scan_facts
              ? { scanFacts: JSON.parse(row.scan_facts) }
              : {}),
            ...(row.video_details
              ? { video: JSON.parse(row.video_details) }
              : {}),
            hasLyrics: row.has_lyrics,
            metadata: song.metadata,
            pictureHash: row.picture_hash,
            albumInput: row.album_input ? JSON.parse(row.album_input) : {
              libraryId,
              rel,
              albumName: row.album_name,
              albumArtistTag: row.artist_kind === 'tagged'
                ? row.album_artist_name
                : null,
              trackArtist: row.artist_name,
              disc: num(row.disc),
            },
          };
        });
      });
    },
    identitySnapshot(): Promise<CatalogIdentity[]> {
      return engine.exclusive((q) =>
        q.all<CatalogIdentity>(`
    SELECT fi.id, fi.library_id, fi.rel_path, fi.size, fi.mtime_ms, fi.dev, fi.ino,
      fi.fingerprint, fi.pcm_md5, COALESCE(fi.album_id, f.album_id) AS album_id,
      COALESCE(fi.fingerprint_scanned, fi.fingerprint IS NOT NULL) AS fingerprint_scanned
    FROM file_identity fi LEFT JOIN files f ON f.id = fi.id ORDER BY fi.id`)
      );
    },
    albumIdentitySnapshot(): Promise<AlbumIdentity[]> {
      return engine.exclusive((q) =>
        q.all<AlbumIdentity>(`
        SELECT id, library_id AS "libraryId", root_dir AS "rootDir"
        FROM album_identity ORDER BY id`)
      );
    },
    /** Readers see the old catalog until the one slot which changes all of it.
     * Songs beyond the last part are staged before, in temporary tables which
     * nobody reads and which end with the process. `signal` ends the staging
     * and the wait for that slot; once the slot has begun it is finished. */
    async replaceCatalog(
      snapshot: CatalogSnapshot,
      signal?: AbortSignal,
    ): Promise<CatalogReceipt> {
      // The last songs are staged in the slot which publishes them all.
      const { files } = snapshot;
      const number = ++publications;
      const staged = {
        files: `staged_files_${number}`,
        identities: `staged_identities_${number}`,
      };
      const rest = Math.max(0, files.length - STAGED_SONGS);
      const publish = () =>
        atomic(engine, async (q) => {
          signal?.throwIfAborted();
          await stageSongs(q, staged, files.slice(rest), rest === 0);
          if (snapshot.sources) {
            const current = await q.all<{ id: string; path: string }>(
              'SELECT id, path FROM libraries ORDER BY id',
            );
            const expected = [...snapshot.sources].sort((a, b) =>
              a.id.localeCompare(b.id)
            );
            if (JSON.stringify(current) !== JSON.stringify(expected)) {
              throw new LibrarySourcesChanged();
            }
          }
          const changes = await trackChanges(q, async () => {
            await trackVisibility(q, () => publishCatalog(q, staged, snapshot));
            if (snapshot.pictures && snapshot.coverage) {
              await writePictures(q, snapshot.pictures, snapshot.coverage);
            }
          }, staged.files);
          // Someone asked for a new look at all of it, not only at changes.
          if (snapshot.scanResult?.mode === 'full') {
            if (
              snapshot.coverage && snapshot.sources &&
              coversLibraries(snapshot.coverage, snapshot.sources)
            ) await lookups?.lookAtAllIn(q, { read: staged.files });
            else await lookups?.lookAtScannedIn(q, staged.files);
          }
          await dropStagedSongs(q, staged);
          return {
            libraries: snapshot.scanResult
              ? await writeScanResult(q, snapshot.scanResult)
              : [],
            changes,
          };
        });
      if (rest === 0) return await publish();
      try {
        for (let at = 0; at < rest; at += STAGED_SONGS) {
          await engine.exclusive((q) =>
            stageSongs(
              q,
              staged,
              files.slice(at, Math.min(at + STAGED_SONGS, rest)),
              at === 0,
            )
          );
          signal?.throwIfAborted();
        }
        return await publish();
      } catch (error) {
        // This fails only when the store is closed, which removes them as well.
        await engine.exclusive((q) => dropStagedSongs(q, staged))
          .catch(() => {});
        throw error;
      }
    },
    /** Everything that can name the files of a library, as it is shown. */
    placedAlbums(libraryId: string, albumId?: string): Promise<PlacedAlbum[]> {
      return engine.exclusive(async (q) => {
        const rows = await q.all<
          PlacedSong & {
            albumId: string;
            name: string | null;
            artistName: string | null;
            artistKind: ArtistKind;
            year: number | null;
          }
        >(
          `SELECT f.id, i.rel_path AS place, f.title, ar.name AS artist,
            f.track, f.disc, al.id AS "albumId", al.name,
            owner.name AS "artistName", al.artist_kind AS "artistKind",
            max(f.year) OVER (PARTITION BY al.id) AS year
          FROM files f JOIN file_identity i ON i.id = f.id
          JOIN albums al ON al.id = f.album_id
          LEFT JOIN artists ar ON ar.id = f.artist_id
          LEFT JOIN artists owner ON owner.id = al.album_artist_id
          WHERE f.library_id = ${esc(libraryId)}${
            albumId === undefined ? '' : ` AND al.id = ${esc(albumId)}`
          }
          ORDER BY lower(owner.name), lower(al.name), al.id,
            f.disc, f.track, i.rel_path`,
        );
        return [...Map.groupBy(rows, (row) => row.albumId)].map(
          ([id, songs]) => {
            const { name, artistName, artistKind, year } = songs[0];
            return {
              id,
              name,
              artistName,
              artistKind,
              year,
              songs: songs.map(({ id, place, title, artist, track, disc }) => ({
                id,
                place,
                title,
                artist,
                track,
                disc,
              })),
            };
          },
        );
      });
    },
    /** Songs of other albums below the topmost folders of these places, in any
     * spelling. An empty one stands for the library's own folder. */
    neighbours(
      libraryId: string,
      albumId: string,
      places: readonly string[],
    ): Promise<Neighbour[]> {
      const wanted = new Set(
        places.map((place) =>
          pathKey(place.includes('/') ? place.split('/', 1)[0] : '')
        ),
      );
      const top = `CASE WHEN contains(i.rel_path, '/')
        THEN split_part(i.rel_path, '/', 1) ELSE '' END`;
      const others = `FROM files f JOIN file_identity i ON i.id = f.id
        WHERE f.library_id = ${esc(libraryId)}
          AND f.album_id <> ${esc(albumId)}`;
      return engine.exclusive(async (q) => {
        const tops = (await q.all<{ name: string }>(
          `SELECT DISTINCT ${top} AS name ${others}`,
        )).filter(({ name }) => wanted.has(pathKey(name)));
        if (!tops.length) return [];
        return await q.all<Neighbour>(
          `SELECT f.album_id AS "albumId", f.id, i.rel_path AS place ${others}
            AND ${top} IN (${tops.map(({ name }) => esc(name)).join(', ')})
          ORDER BY i.rel_path`,
        );
      });
    },
    /** For whoever remembers a path: the name that Melofon gave it since. */
    renamed: renames.follow,
    /** The songs which are known at these places of a library, with the file
     * that the last scan or save saw there. */
    songsAt(
      libraryId: string,
      paths: readonly string[],
    ): Promise<Map<string, KnownFile>> {
      if (!paths.length) return Promise.resolve(new Map());
      return engine.exclusive(async (q) =>
        new Map(
          (await q.all<KnownFile & { path: string }>(
            `SELECT rel_path AS path, id, dev, ino, size,
              mtime_ms AS "mtimeMs", fingerprint
            FROM file_identity WHERE present AND library_id = ${esc(libraryId)}
              AND rel_path IN (${idSet(paths)})`,
          )).map(({ path, ...file }) => [path, {
            ...file,
            dev: num(file.dev),
            ino: num(file.ino),
          }]),
        )
      );
    },
    /** In the slot which records the move, so that both tell the same. Albums
     * and folders follow with the next scan of these places. */
    async moveFileIn(q: Queries, file: MovedCatalogFile): Promise<void> {
      const { libraryId, libraryPath, from, to, kind } = file;
      const [library] = await q.all<{ path: string }>(
        'SELECT path FROM libraries WHERE id = ?',
        [libraryId],
      );
      if (library?.path !== libraryPath) throw new LibrarySourcesChanged();
      if (kind === 'song') {
        await moveSong(q, file);
        const root = libraryPath.replace(/\/+$/, '');
        q.afterCommit(() =>
          renames.add(file.songId!, `${root}/${from}`, `${root}/${to}`)
        );
      }
      if (kind === 'picture') {
        await q.run(`DELETE FROM catalog_pictures
          WHERE library_id = ${esc(libraryId)} AND rel_path = ${esc(to)}`);
        await q.run(`UPDATE catalog_pictures SET rel_path = ${esc(to)}
          WHERE library_id = ${esc(libraryId)} AND rel_path = ${esc(from)}`);
      }
      await advanceCatalogRevision(q);
    },
    /** These songs have other places, and their album is complete again. A scan
     * finds nothing changed after that, so it is said here. */
    async lookAtMovedIn(q: Queries, songIds: readonly string[]): Promise<void> {
      if (!songIds.length) return;
      const rows = await q.all<
        { song: string; album: string | null; artist: string | null }
      >(
        `WITH moved AS (
          SELECT f.id, f.album_id, f.artist_id, al.album_artist_id, f.tag_details
          FROM files f LEFT JOIN albums al ON al.id = f.album_id
          WHERE f.id IN (${idSet(songIds)}))
        SELECT DISTINCT id AS song, album_id AS album,
          unnest([artist_id, album_artist_id]) AS artist FROM moved
        UNION SELECT id, album_id, json_extract_string(credit, '$.artist.id')
          FROM moved, UNNEST(json_extract(tag_details, '$.credits[*]'))
            AS c(credit)`,
      );
      await lookups?.lookAtIn(q, {
        songs: [...new Set(rows.map(({ song }) => song))],
        albums: [...new Set(rows.flatMap(({ album }) => album ?? []))],
        artists: [...new Set(rows.flatMap(({ artist }) => artist ?? []))],
      });
    },
    libraryCount(): Promise<number> {
      return engine.exclusive(async (q) =>
        (await q.all<{ n: number }>(
          'SELECT COUNT(*) AS n FROM libraries',
        ))[0].n
      );
    },
    duplicates(): Promise<DuplicateGroup[]> {
      return engine.exclusive(async (q) => {
        const rows = await q.all<{
          id: string;
          library_id: string;
          rel_path: string;
          fingerprint: string;
        }>(`
        SELECT id, library_id, rel_path, fingerprint FROM file_identity
        WHERE present AND fingerprint IN (
          SELECT fingerprint FROM file_identity
          WHERE present AND fingerprint IS NOT NULL
          GROUP BY fingerprint HAVING COUNT(*) > 1
        ) ORDER BY fingerprint, rel_path, library_id, id`);
        const groups: DuplicateGroup[] = [];
        for (const row of rows) {
          let group = groups[groups.length - 1];
          if (group?.fingerprint !== row.fingerprint) {
            group = { fingerprint: row.fingerprint, files: [] };
            groups.push(group);
          }
          group.files.push({
            id: row.id,
            libraryId: row.library_id,
            relPath: row.rel_path,
          });
        }
        return groups;
      });
    },
    events({ limit }: { limit: number }): Promise<FileEvent[]> {
      if (!Number.isSafeInteger(limit) || limit < 0) {
        return Promise.reject(new RangeError('invalid event limit'));
      }
      return engine.exclusive(async (q) => {
        const rows = await q.all<{
          seq: number;
          at_ms: number;
          kind: FileEvent['kind'];
          file_id: string;
          fingerprint: string | null;
          from_library_id: string | null;
          from_path: string | null;
          to_library_id: string | null;
          to_path: string | null;
          candidates: string[] | null;
        }>(`
        SELECT seq, epoch_ms(occurred_at)::BIGINT AS at_ms, kind, file_id,
               fingerprint, from_library_id, from_path, to_library_id, to_path,
               candidates FROM file_events ORDER BY seq DESC LIMIT ${limit}`);
        return rows.map((row) => ({
          seq: Number(row.seq),
          occurredAtMs: Number(row.at_ms),
          kind: row.kind,
          fileId: row.file_id,
          fingerprint: row.fingerprint,
          fromLibraryId: row.from_library_id,
          fromPath: row.from_path,
          toLibraryId: row.to_library_id,
          toPath: row.to_path,
          candidates: row.candidates ?? [],
        }));
      });
    },
    firstSeen(ids: string[]): Promise<Record<string, number>> {
      return engine.exclusive(async (q) => {
        if (ids.length === 0) return {};
        const rows = await q.all<{ id: string; at_ms: number }>(`
        SELECT id, epoch_ms(first_seen_at)::BIGINT AS at_ms FROM file_identity
        WHERE id IN (${[...new Set(ids)].map(esc).join(', ')})`);
        const out: Record<string, number> = {};
        for (const row of rows) out[row.id] = Number(row.at_ms);
        return out;
      });
    },
    listLibraries(): Promise<LibraryRow[]> {
      return engine.exclusive(libraries);
    },
    librariesSnapshot(): Promise<
      { libraries: LibraryRow[]; revision: string }
    > {
      return engine.exclusive(async (q) => ({
        libraries: await libraries(q),
        revision: await catalogRevision(q),
      }));
    },
    addLibrary(row: Omit<LibraryRow, 'available'>): Promise<LibraryRow> {
      return atomic(engine, async (q) => {
        await checkLibraryPath(q, row.path);
        // A path hash is the preferred initial ID, not a reservation of that
        // path forever: another library may have kept the ID while moving.
        // Allocate under the same exclusive transaction as the path check.
        let added = { ...row, available: true };
        while (
          (await q.all(`SELECT id FROM libraries WHERE id = ${esc(added.id)}`))
            .length
        ) {
          added = { ...added, id: crypto.randomUUID().replaceAll('-', '') };
        }
        const stmt = await q.prepare(
          'INSERT INTO libraries (id, name, path) VALUES (?, ?, ?)',
        );
        try {
          stmt.bindVarchar(1, added.id);
          stmt.bindVarchar(2, added.name);
          stmt.bindVarchar(3, added.path);
          await stmt.run();
        } finally {
          stmt.destroySync();
        }
        await advanceCatalogRevision(q);
        return added;
      });
    },
    updateLibrary(
      id: string,
      input: { name?: string; path?: string },
    ): Promise<{ library: LibraryRow; pathChanged: boolean }> {
      return atomic(engine, async (q) => {
        const rows = await q.all<LibraryRow>(
          `SELECT l.id, l.name, l.path, COALESCE(s.available, true) AS available FROM libraries l LEFT JOIN scan_libraries s ON s.library_id = l.id WHERE l.id = ${
            esc(id)
          }`,
        );
        if (!rows[0]) throw new LibraryError('not_found', 'Library not found');
        const row = { ...rows[0], ...input };
        await checkLibraryPath(q, row.path, id);
        await q.run(
          `UPDATE libraries SET name = ${esc(row.name)}, path = ${
            esc(row.path)
          } WHERE id = ${esc(id)}`,
        );
        // Effects must use this transaction's before/after fact, never a
        // caller snapshot taken before asynchronous filesystem validation.
        await advanceCatalogRevision(q);
        // Its name is part of what a lookup is told about an album.
        if (row.name !== rows[0].name) await lookups?.lookAtLibraryIn(q, id);
        return { library: row, pathChanged: row.path !== rows[0].path };
      });
    },
    removeLibrary(id: string): Promise<boolean> {
      return atomic(engine, async (q) => {
        const existing = await q.all(
          `SELECT id FROM libraries WHERE id = ${esc(id)}`,
        );
        if (existing.length === 0) return false;
        await trackChanges(q, async () => {
          await q.run(`DELETE FROM libraries WHERE id = ${esc(id)}`);
          await q.run(
            `DELETE FROM catalog_pictures WHERE library_id = ${esc(id)}`,
          );
          await trackVisibility(
            q,
            () => q.run(`DELETE FROM files WHERE library_id = ${esc(id)}`),
          );
          await q.run(
            `DELETE FROM albums WHERE id NOT IN
               (SELECT DISTINCT album_id FROM files WHERE album_id IS NOT NULL)`,
          );
          await pruneArtists(q);
        });
        return true;
      });
    },
  };
}
