import type {
  AlbumDetail,
  ArtistInfo,
  CollectionPage,
  FolderResults,
  Genre,
  IndexedPage,
  IndexEntry,
  Library,
} from '../protocol/catalog.ts';
import { hasFeature, hasRight } from '../protocol/capabilities.ts';
import type {
  Album,
  Artist,
  Me,
  Playlist,
  Server,
  Song,
} from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { ArtworkCache } from './artwork-cache.ts';
import {
  catalogUrl,
  libraryParam,
  type LibraryScope,
  type QueryParams,
  resolveArtwork,
} from './catalog-query.ts';
import type { Clock, EventBus } from './events.ts';
import { createRefreshSettlement } from './refresh-settlement.ts';
import { createSearch } from './search.ts';
import { createState, type StateFactory } from './state.ts';

export type { LibraryScope } from './catalog-query.ts';
export type MediaKind = 'album' | 'artist' | 'song';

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

export interface CatalogPage<T> {
  items: T[];
  offset: number;
  total: number;
  index?: IndexEntry[] | null;
}

type PageReader<T> = (
  offset: number,
  signal: AbortSignal,
) => Promise<CatalogPage<T>>;
type Reader<T> = (signal: AbortSignal) => Promise<T>;
type Refresh = () => Promise<void> | undefined;
type Watcher = (read: Refresh, reset: () => void) => () => void;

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

function createRead<T>(factory: StateFactory, api: ApiClient, watch: Watcher) {
  const empty = { data: null as T | null, busy: false, error: null as unknown };
  const store = factory(empty);
  const settlement = createRefreshSettlement();
  let pending: AbortController | undefined;
  let retry: Reader<T> | undefined;

  function cancel(): void {
    pending?.abort();
    pending = undefined;
    settlement.settle();
    store.update(empty);
  }

  async function run(read: Reader<T>): Promise<void> {
    pending?.abort();
    const request = pending = new AbortController();
    const generation = api.generation;
    function current(): boolean {
      return pending === request && generation === api.generation;
    }
    store.update({ error: null, busy: true });
    try {
      const data = await read(request.signal);
      if (current()) store.update({ data });
    } catch (error) {
      if (current()) store.update({ error });
    } finally {
      if (current()) {
        pending = undefined;
        settlement.settle();
        store.update({ busy: false });
      }
    }
  }

  function start(read: Reader<T>): Promise<void> {
    cancel();
    retry = read;
    return run(read);
  }

  function refresh(): Promise<void> | undefined {
    if (!retry) return;
    const done = settlement.wait();
    void run(retry);
    return done;
  }

  function clear(): void {
    retry = undefined;
    cancel();
  }

  const unwatch = watch(refresh, clear);
  function dispose(): void {
    unwatch();
    clear();
  }

  return {
    get state() {
      return store.state;
    },
    start,
    run,
    refresh,
    clear,
    dispose,
  };
}

function createPager<T>(factory: StateFactory, api: ApiClient, watch: Watcher) {
  const read = createRead<CatalogPage<T>>(factory, api, watch);
  let source: PageReader<T> | undefined;
  let startOffset = 0;
  let loaded = 0;

  async function window(signal: AbortSignal): Promise<CatalogPage<T>> {
    const fetchPage = source!;
    const from = startOffset;
    let page = await fetchPage(from, signal);
    const items = [...page.items];
    while (
      items.length < loaded && page.items.length &&
      from + items.length < page.total
    ) {
      signal.throwIfAborted();
      page = await fetchPage(from + items.length, signal);
      for (const item of page.items) items.push(item);
    }
    signal.throwIfAborted();
    loaded = items.length;
    return { items, offset: from, total: page.total, index: page.index };
  }

  function start(reader: PageReader<T>, offset = 0): Promise<void> {
    source = reader;
    startOffset = offset;
    loaded = 0;
    return read.start(window);
  }

  function jump(offset: number): Promise<void> | undefined {
    if (source) return start(source, offset);
  }

  function more(): Promise<void> | undefined {
    const { data, busy } = read.state;
    if (
      !data || busy || !source || data.offset + data.items.length >= data.total
    ) return;
    const fetchPage = source;
    return read.run(async function append(signal) {
      const next = await fetchPage(data.offset + data.items.length, signal);
      signal.throwIfAborted();
      const items = [...data.items, ...next.items];
      loaded = items.length;
      return { ...next, offset: data.offset, items };
    });
  }

  return {
    get state() {
      return read.state;
    },
    start,
    jump,
    more,
    refresh: read.refresh,
    dispose: read.dispose,
  };
}

export function createCatalog(ports: {
  api: ApiClient;
  artwork: ArtworkCache;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  clock: Pick<Clock, 'after'>;
  server(): Server | null;
  account(): Me | null;
  seed(): string;
  factory?: StateFactory;
}) {
  const { api, artwork } = ports;
  const factory = ports.factory ?? createState;
  const watchers = new Map<Refresh, () => void>();
  const personalWrites = factory({
    pending: new Map<string, AbortController>(),
  });
  let generation: number | null = null;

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

  async function refresh(): Promise<void> {
    if (generation !== api.generation) return;
    await Promise.all([...watchers.keys()].map((read) => read()));
  }

  const libraries = resource<Library[]>();

  async function listLibraries(signal: AbortSignal): Promise<Library[]> {
    const { data } = await api.request<CollectionPage<'libraries', Library>>(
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
    for (const request of personalWrites.state.pending.values()) {
      request.abort();
    }
    personalWrites.update({ pending: new Map() });
    for (const clear of watchers.values()) clear();
  }

  function browse<K extends string, T>(
    path: string,
    key: K,
    params: QueryParams,
    resolve?: (
      item: T,
      url: string,
      admission: ReturnType<ArtworkCache['capture']>,
    ) => T,
  ): PageReader<T> {
    return async function readPage(offset, signal) {
      const admission = artwork.capture(signal);
      const { data, url } = await api.request<IndexedPage<K, T>>(
        catalogUrl(path, { ...params, offset }),
        { signal },
      );
      return {
        items: resolve
          ? data[key].map((item) => resolve(item, url, admission))
          : data[key],
        offset: data.offset,
        total: data.total,
        index: data.index,
      };
    };
  }

  function personal(filters: PersonalFilters): PersonalFilters {
    return hasFeature(ports.server(), 'personal')
      ? { isStarred: filters.isStarred, minRating: filters.minRating }
      : {};
  }

  function albums(
    { libraryIds, sort = 'recent', genre, ...filters }: AlbumFilters = {},
  ): PageReader<Album> {
    return browse('/albums', 'albums', {
      libraryId: libraryParam(libraryIds),
      sort,
      genre,
      seed: sort === 'random' ? ports.seed() : undefined,
      ...personal(filters),
    }, resolveArtwork);
  }

  function artists(
    { libraryIds, index, ...filters }: ArtistFilters = {},
  ): PageReader<Artist> {
    return browse('/artists', 'artists', {
      libraryId: libraryParam(libraryIds),
      index,
      ...personal(filters),
    }, resolveArtwork);
  }

  function songs(
    { libraryIds, sort, genre, fromYear, toYear, ...filters }: SongFilters = {},
  ): PageReader<Song> {
    return browse('/songs', 'songs', {
      libraryId: libraryParam(libraryIds),
      sort,
      genre,
      fromYear,
      toYear,
      seed: sort === 'random' ? ports.seed() : undefined,
      ...personal(filters),
    }, resolveSong);
  }

  function genres(libraryIds?: LibraryScope): PageReader<Genre> {
    return browse('/genres', 'genres', { libraryId: libraryParam(libraryIds) });
  }

  function artistAlbums(
    id: string,
    libraryIds?: LibraryScope,
  ): PageReader<Album> {
    return browse(`${mediaPath('artist', id)}/albums`, 'albums', {
      libraryId: libraryParam(libraryIds),
    }, resolveArtwork);
  }

  async function album(
    id: string,
    libraryIds: LibraryScope,
    signal?: AbortSignal,
  ): Promise<AlbumDetail> {
    const admission = artwork.capture(signal);
    const { data, url } = await api.request<{ album: AlbumDetail }>(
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
    const { data, url } = await api.request<{ artist: Artist }>(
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
    const { data, url } = await api.request<{ info: ArtistInfo }>(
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

  async function generatedSongs(
    path: string,
    libraryIds: LibraryScope,
    signal?: AbortSignal,
  ): Promise<Song[]> {
    const admission = artwork.capture(signal);
    const { data, url } = await api.request<CollectionPage<'songs', Song>>(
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
    return generatedSongs(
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
    return generatedSongs(`${mediaPath(kind, id)}/mix`, libraryIds, signal);
  }

  async function song(id: string, signal?: AbortSignal): Promise<Song> {
    const admission = artwork.capture(signal);
    const { data, url } = await api.request<{ song: Song }>(
      mediaPath('song', id),
      { signal },
    );
    return resolveSong(data.song, url, admission);
  }

  function songPlaylists(id: string): PageReader<Playlist> {
    return browse(
      `${mediaPath('song', id)}/playlists`,
      'playlists',
      {},
      resolveArtwork,
    );
  }

  function playlistSongs(id: string): PageReader<Song> {
    return browse(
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
    const { data, url } = await api.request<FolderResults>(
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
    await api.request('/admin/libraries', {
      method: 'POST',
      body: { name, path },
      priority: 'interactive',
    });
    void refresh();
  }

  function search() {
    return createSearch({ api, factory, watch, clock: ports.clock });
  }

  const releaseChanges = ports.events.onChanged(function invalidate(changes) {
    if (changes.personal || changes.libraries?.aspects.includes('catalog')) {
      void refresh();
    }
  });
  const releaseReconnect = ports.events.onReconnect(refresh);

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
    song,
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
