import type {
  AlbumDetail,
  ArtistInfo,
  CollectionPage,
  FolderResults,
  Genre,
  IndexEntry,
  Library,
} from '../protocol/catalog.ts';
import { hasFeature, hasRight } from '../protocol/capabilities.ts';
import type { ApiResponse, RoutesReadAs } from '../protocol/responses.ts';
import type {
  Album,
  Artist,
  Me,
  Playlist,
  Server,
  Song,
} from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import { addLibraryRoot } from './admin-libraries.ts';
import type { ArtworkCache } from './artwork-cache.ts';
import {
  catalogUrl,
  libraryParam,
  type LibraryScope,
  type QueryParams,
  resolveArtwork,
} from './catalog-query.ts';
import {
  createPager,
  createRead,
  type PageReader,
  type Refresh,
} from './collection-reads.ts';
import type { Clock, EventBus } from './events.ts';
import { createSearch } from './search.ts';
import { createSongResolver } from './song-resolver.ts';
import { createState, type StateFactory } from './state.ts';

export type { LibraryScope } from './catalog-query.ts';
export type { CatalogPage } from './collection-reads.ts';
export type MediaKind = 'album' | 'artist' | 'song';

/** What a browse page may add to its rows; not every listing sends these. */
type BrowsePage<K extends string, T> = CollectionPage<K, T> & {
  index?: IndexEntry[] | null;
  version?: number;
};
type SongsPage = CollectionPage<'songs', Song>;

type SongSort = 'name' | 'artist' | 'year' | 'newest';
export type AlbumsSort = 'recent' | 'frequent' | SongSort | 'random';
export type SongsSort = SongSort | `-${SongSort}` | 'random';

interface Scope {
  libraryIds?: LibraryScope;
}

interface PersonalFilters {
  isStarred?: boolean;
  minRating?: number;
}

export interface AlbumFilters extends Scope, PersonalFilters {
  sort?: AlbumsSort;
  genre?: string;
}

export interface SongFilters extends Scope, PersonalFilters {
  sort?: SongsSort;
  genre?: string;
  fromYear?: number;
  toYear?: number;
}

export interface ArtistFilters extends Scope, PersonalFilters {
  index?: boolean;
}

export function mediaPath(kind: MediaKind, id: string): string {
  return `/${kind}s/${encodeURIComponent(id)}`;
}

export function supportsPersonal(kind: MediaKind, id: string): boolean {
  return kind !== 'artist' || (id !== 'various' && id !== 'unknown');
}

export function groupDiscs(album: AlbumDetail) {
  const titles = new Map(
    album.metadata?.discTitles.map(({ disc, title }) => [disc, title]),
  );
  const discs = new Map<number, Song[]>();
  for (const song of album.songs) {
    const disc = song.disc || 1;
    const songs = discs.get(disc);
    if (songs) songs.push(song);
    else discs.set(disc, [song]);
  }
  return [...discs].map(([disc, songs]) => ({
    disc,
    title: titles.get(disc) ?? null,
    songs,
  }));
}

export function createCatalog(ports: {
  api: ApiClient;
  artwork: ArtworkCache;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  clock: Pick<Clock, 'after'>;
  server(): Server | null;
  account(): Me | null;
  seed(): string;
  onSongsInvalidated?(): void;
  factory?: StateFactory;
}) {
  const { api, artwork } = ports;
  const factory = ports.factory ?? createState;
  const watchers = new Map<Refresh, () => void>();
  const personalWrites = factory({
    pending: new Map<string, AbortController>(),
  });
  let generation: number | null = null;
  const songResolver = createSongResolver({ ...ports, resolve: resolveSong });

  function resolveSong(
    song: Song,
    url: string,
    admission: ReturnType<ArtworkCache['capture']>,
  ): Song {
    const resolved = resolveArtwork(song, url);
    admission.song(song.id, resolved.artwork);
    return resolved;
  }

  function watch(read: Refresh, reset: () => void): () => void {
    watchers.set(read, reset);
    return () => watchers.delete(read);
  }

  function resource<T>() {
    return createRead<T>(factory, api, watch);
  }

  function page<T>() {
    return createPager<T>(factory, api, watch);
  }

  async function refresh(catalogChanged = false): Promise<void> {
    if (generation !== api.generation) return;
    songResolver.invalidate();
    ports.onSongsInvalidated?.();
    // The artwork cache already observes library catalog events. Other
    // refreshes must also notify mounted artwork readers of the new epoch.
    if (!catalogChanged) artwork.invalidateSongs();
    await Promise.all([...watchers.keys()].map((read) => read()));
  }

  const libraries = createRead<Library[]>(factory, api, watch, {
    keepErrorOnInvalidation: true,
  });

  async function listLibraries(signal: AbortSignal): Promise<Library[]> {
    const { data } = await api.request<ApiResponse<'GET /libraries'>>(
      '/libraries',
      { signal },
    );
    return data.libraries;
  }

  function start(): Promise<void> | undefined {
    if (generation === api.generation) return;
    generation = api.generation;
    return libraries.start(listLibraries);
  }

  function reset(): void {
    generation = null;
    songResolver.invalidate();
    for (const request of personalWrites.state.pending.values()) {
      request.abort();
    }
    personalWrites.update({ pending: new Map() });
    for (const clear of watchers.values()) clear();
  }

  function browse<
    _Route extends RoutesReadAs<BrowsePage<K, T>>,
    K extends string,
    T,
  >(
    path: string,
    key: K,
    params: QueryParams,
    resolve?: (
      item: T,
      url: string,
      admission: ReturnType<ArtworkCache['capture']>,
    ) => T,
    filters: PersonalFilters = {},
  ): PageReader<T> {
    return async function readPage(offset, signal) {
      const admission = artwork.capture(signal);
      const own = personal(filters);
      const { data, url } = await api.request<BrowsePage<K, T>>(
        catalogUrl(path, { ...params, ...own, offset }),
        { signal },
      );
      // Rows with and without the filter are two lists: never join them.
      const version = data.version ??
        (own.isStarred || own.minRating ? 1 : undefined);
      return {
        items: resolve
          ? data[key].map((item) => resolve(item, url, admission))
          : data[key],
        offset: data.offset,
        total: data.total,
        index: data.index,
        ...(version !== undefined && { version }),
      };
    };
  }

  /** Asked for every read. A view which asked while it chooses its list would
   * start that list again whenever the facts about the server arrive. */
  function personal(filters: PersonalFilters): PersonalFilters {
    return hasFeature(ports.server(), 'personal')
      ? { isStarred: filters.isStarred, minRating: filters.minRating }
      : {};
  }

  function albums(
    { libraryIds, sort = 'recent', genre, ...filters }: AlbumFilters = {},
  ): PageReader<Album> {
    return browse<'GET /albums', 'albums', Album>(
      '/albums',
      'albums',
      {
        libraryId: libraryParam(libraryIds),
        sort,
        genre,
        seed: sort === 'random' ? ports.seed() : undefined,
      },
      resolveArtwork,
      filters,
    );
  }

  function artists(
    { libraryIds, index, ...filters }: ArtistFilters = {},
  ): PageReader<Artist> {
    return browse<'GET /artists', 'artists', Artist>(
      '/artists',
      'artists',
      {
        libraryId: libraryParam(libraryIds),
        index,
      },
      resolveArtwork,
      filters,
    );
  }

  function songs(
    { libraryIds, sort, genre, fromYear, toYear, ...filters }: SongFilters = {},
  ): PageReader<Song> {
    return browse<'GET /songs', 'songs', Song>(
      '/songs',
      'songs',
      {
        libraryId: libraryParam(libraryIds),
        sort,
        genre,
        fromYear,
        toYear,
        seed: sort === 'random' ? ports.seed() : undefined,
      },
      resolveSong,
      filters,
    );
  }

  function genres(libraryIds?: LibraryScope): PageReader<Genre> {
    return browse<'GET /genres', 'genres', Genre>('/genres', 'genres', {
      libraryId: libraryParam(libraryIds),
    });
  }

  function artistAlbums(
    id: string,
    libraryIds?: LibraryScope,
  ): PageReader<Album> {
    return browse<'GET /artists/{id}/albums', 'albums', Album>(
      `${mediaPath('artist', id)}/albums`,
      'albums',
      { libraryId: libraryParam(libraryIds) },
      resolveArtwork,
    );
  }

  async function album(
    id: string,
    libraryIds: LibraryScope,
    signal?: AbortSignal,
  ): Promise<AlbumDetail> {
    const admission = artwork.capture(signal);
    const { data, url } = await api.request<ApiResponse<'GET /albums/{id}'>>(
      catalogUrl(mediaPath('album', id), {
        libraryId: libraryParam(libraryIds),
      }),
      { signal },
    );
    return {
      ...resolveArtwork(data.album, url),
      songs: data.album.songs.map((song) => resolveSong(song, url, admission)),
    };
  }

  async function artist(
    id: string,
    libraryIds: LibraryScope,
    signal?: AbortSignal,
  ): Promise<Artist> {
    const { data, url } = await api.request<ApiResponse<'GET /artists/{id}'>>(
      catalogUrl(mediaPath('artist', id), {
        libraryId: libraryParam(libraryIds),
      }),
      { signal },
    );
    return resolveArtwork(data.artist, url);
  }

  async function artistInfo(
    id: string,
    libraryIds: LibraryScope,
    signal?: AbortSignal,
  ): Promise<ArtistInfo> {
    const { data, url } = await api.request<
      ApiResponse<'GET /artists/{id}/info'>
    >(
      catalogUrl(`${mediaPath('artist', id)}/info`, {
        libraryId: libraryParam(libraryIds),
      }),
      { signal, priority: 'background' },
    );
    return {
      ...data.info,
      similarArtists: data.info.similarArtists.map((row) =>
        row.present ? resolveArtwork(row, url) : row
      ),
    };
  }

  async function generatedSongs<_Route extends RoutesReadAs<SongsPage>>(
    path: string,
    libraryIds: LibraryScope,
    signal?: AbortSignal,
  ): Promise<Song[]> {
    const admission = artwork.capture(signal);
    const { data, url } = await api.request<SongsPage>(
      catalogUrl(path, { libraryId: libraryParam(libraryIds) }),
      { signal },
    );
    return data.songs.map((song) => resolveSong(song, url, admission));
  }

  function topSongs(
    id: string,
    libraryIds: LibraryScope,
    signal?: AbortSignal,
  ): Promise<Song[]> {
    return generatedSongs<'GET /artists/{id}/top-songs'>(
      `${mediaPath('artist', id)}/top-songs`,
      libraryIds,
      signal,
    );
  }

  function mix(
    kind: MediaKind,
    id: string,
    libraryIds: LibraryScope,
    signal?: AbortSignal,
  ): Promise<Song[]> {
    return generatedSongs<`GET /${MediaKind}s/{id}/mix`>(
      `${mediaPath(kind, id)}/mix`,
      libraryIds,
      signal,
    );
  }

  function songPlaylists(id: string): PageReader<Playlist> {
    return browse<'GET /songs/{id}/playlists', 'playlists', Playlist>(
      `${mediaPath('song', id)}/playlists`,
      'playlists',
      {},
      resolveArtwork,
    );
  }

  function playlistSongs(id: string): PageReader<Song> {
    return browse<'GET /playlists/{id}/songs', 'songs', Song>(
      `/playlists/${encodeURIComponent(id)}/songs`,
      'songs',
      {},
      resolveSong,
    );
  }

  async function folders(
    libraryIds: LibraryScope,
    path: string,
    offsets: { folderOffset?: number; songOffset?: number },
    signal?: AbortSignal,
  ): Promise<FolderResults> {
    const admission = artwork.capture(signal);
    const params = {
      libraryId: libraryParam(libraryIds),
      path: path || undefined,
      ...offsets,
    };
    const { data, url } = await api.request<ApiResponse<'GET /folders'>>(
      catalogUrl('/folders', params),
      { signal },
    );
    return {
      ...data,
      songs: {
        ...data.songs,
        songs: data.songs.songs.map((row) => resolveSong(row, url, admission)),
      },
    };
  }

  function personalWriting(kind: MediaKind, id: string): boolean {
    return personalWrites.state.pending.has(mediaPath(kind, id));
  }

  async function writePersonal(
    kind: MediaKind,
    id: string,
    field: 'star' | 'rating',
    method: 'PUT' | 'DELETE',
    body?: { rating: number | null },
  ): Promise<void> {
    const at = api.generation;
    const key = mediaPath(kind, id);
    if (
      generation !== at || personalWriting(kind, id) ||
      !hasFeature(ports.server(), 'personal') || !supportsPersonal(kind, id)
    ) return;
    const request = new AbortController();
    personalWrites.update({
      pending: new Map(personalWrites.state.pending).set(key, request),
    });
    function current(): boolean {
      return api.generation === at &&
        personalWrites.state.pending.get(key) === request;
    }
    try {
      await api.request(`${key}/${field}`, {
        method,
        body,
        priority: 'interactive',
        signal: request.signal,
      });
      if (current()) await refresh();
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (personalWrites.state.pending.get(key) === request) {
        const pending = new Map(personalWrites.state.pending);
        pending.delete(key);
        personalWrites.update({ pending });
      }
    }
  }

  function setStar(
    kind: MediaKind,
    id: string,
    starred: boolean,
  ): Promise<void> {
    return writePersonal(kind, id, 'star', starred ? 'PUT' : 'DELETE');
  }

  function setRating(
    kind: MediaKind,
    id: string,
    rating: number | null,
  ): Promise<void> {
    return writePersonal(kind, id, 'rating', 'PUT', { rating });
  }

  async function addLibrary(name: string, path: string): Promise<void> {
    if (
      generation !== api.generation ||
      !hasRight(ports.account(), 'admin.libraries')
    ) return;
    await addLibraryRoot(api, { name, path });
    void refresh();
  }

  function search() {
    return createSearch({ api, factory, watch, clock: ports.clock });
  }

  const releaseChanges = ports.events.onChanged(function invalidate(changes) {
    const catalogChanged = changes.libraries?.aspects.includes('catalog');
    if (changes.personal || catalogChanged) {
      void refresh(catalogChanged);
    }
  });
  const releaseReconnect = ports.events.onReconnect(() => refresh());

  function dispose(): void {
    reset();
    releaseChanges();
    releaseReconnect();
    watchers.clear();
  }

  return {
    start,
    reset,
    dispose,
    libraries,
    resource,
    page,
    albums,
    artists,
    songs,
    genres,
    folders,
    album,
    artist,
    artistAlbums,
    artistInfo,
    topSongs,
    song: songResolver.read,
    songPlaylists,
    playlistSongs,
    mix,
    search,
    personalWriting,
    setStar,
    setRating,
    addLibrary,
  };
}

export type Catalog = ReturnType<typeof createCatalog>;
