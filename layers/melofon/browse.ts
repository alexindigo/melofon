import type {
  AlbumPageOptions,
  ArtistPageOptions,
  BrowsePageOptions,
  CatalogIndexEntry,
  HatContext,
  HatRequest,
  PersonalFilter,
  PlaylistPageOptions,
  SongRow,
} from './types.ts';
import type { IndexedPage } from '#protocol/catalog.ts';
import type { Sent } from '#protocol/compatibility.ts';
import { fail, invalidField } from './errors.ts';
import { queryFields } from './input.ts';

/** Each browse route opts into its query vocabulary; duplicates never win. */
export function browseQuery(request: HatRequest, allowed: string[] = []) {
  return queryFields(new URL(request._raw.url).searchParams, allowed);
}

export function browseInteger(
  params: URLSearchParams,
  key: string,
  fallback: number,
  min: number,
  max = 9007199254740991,
): number {
  const raw = params.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (
    !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min ||
    value > max
  ) {
    invalidField(key, `Invalid ${key}`);
  }
  return value;
}

export function browseLibrary(params: URLSearchParams): string[] | undefined {
  const raw = params.get('libraryId');
  if (raw === null) return undefined;
  const ids = raw.split(',');
  if (ids.includes('')) invalidField('libraryId', 'Invalid library ID');
  return [...new Set(ids)].sort();
}

export function matchesLibrary(
  id: string | null,
  filter?: readonly string[],
): boolean {
  return filter === undefined || (id !== null && filter.includes(id));
}

function booleanOption(params: URLSearchParams, key: string) {
  const raw = params.get(key);
  if (raw === null) return {};
  if (raw !== 'true' && raw !== 'false') {
    invalidField(key, `Invalid ${key}`);
  }
  return { [key]: raw === 'true' };
}

const personalKeys = ['isStarred', 'minRating'];
const songPageKeys = [
  'libraryId',
  'offset',
  'limit',
  'sort',
  'genre',
  'seed',
  'fromYear',
  'toYear',
  'natural',
  'sortTags',
  'index',
];

export async function songBatchIds(request: HatRequest, context: HatContext) {
  if (!new URL(request._raw.url).searchParams.has('ids')) return undefined;
  const params = browseQuery(request, [
    'ids',
    ...songPageKeys,
    ...personalKeys,
  ]);
  for (const key of params.keys()) {
    if (key !== 'ids') invalidField(key, `${key} cannot be combined with ids`);
  }
  const ids = params.get('ids')!.split(',');
  const limit = await songBatchLimit(context);
  if (ids.length > limit) {
    fail(400, 'invalid_field', 'Too many song IDs', { field: 'ids', limit });
  }
  if (ids.includes('')) invalidField('ids', 'Song IDs must not be empty');
  return ids;
}

export async function songBatchLimit(context: HatContext): Promise<number> {
  return Number(await context.app.state.getTyped('songs.batchMaxIds'));
}

export function personalFilter(
  params: URLSearchParams,
  userId: string,
): PersonalFilter | undefined {
  if (!personalKeys.some((key) => params.has(key))) return undefined;
  return {
    userId,
    ...booleanOption(params, 'isStarred'),
    ...(params.has('minRating')
      ? { minRating: browseInteger(params, 'minRating', 0, 1, 5) }
      : {}),
  };
}

function nameOptions(params: URLSearchParams) {
  return {
    ...booleanOption(params, 'natural'),
    ...booleanOption(params, 'sortTags'),
  };
}

function pageOptions(params: URLSearchParams, sort: string) {
  const index = booleanOption(params, 'index');
  if (index.index && sort !== 'name') {
    invalidField('index', 'Index requires name sort');
  }
  return {
    ...nameOptions(params),
    ...index,
    ...(params.get('sort')?.startsWith('-') ? { descending: true } : {}),
  };
}

/** The store supplies facts/ranks; native labels and index spelling live here. */
export function indexPayload(
  index: CatalogIndexEntry[] | undefined,
  ignoredArticles: string[] = [],
): Sent<Pick<IndexedPage<string, unknown>, 'index' | 'ignoredArticles'>> {
  if (index === undefined) return { ignoredArticles: null, index: null };
  return {
    ignoredArticles,
    index: index.map((entry) => {
      const key = entry.kind === 'text'
        ? entry.initial?.toUpperCase() || '#'
        : entry.kind;
      return {
        key,
        label: entry.kind === 'unknown'
          ? '[Unknown Artist]'
          : entry.kind === 'various'
          ? '[Various Artists]'
          : key,
        offset: entry.offset,
        count: entry.count,
      };
    }),
  };
}

async function browsePaging(
  params: URLSearchParams,
  context: HatContext,
  category = '',
) {
  const paging = await offsetLimit(params, context, category);
  const order = await context.app.library.order();
  return {
    ignoredArticles: order.ignoredArticles,
    articleRevision: order.revision,
    folderId: browseLibrary(params),
    ...paging,
  };
}

export async function offsetLimit(
  params: URLSearchParams,
  context: HatContext,
  category = '',
) {
  const max = Number(
    await context.app.state.getTyped('melofon.browseMaxPageRecords'),
  );
  const defaultLimit = Number(
    await context.app.state.getTyped('melofon.browsePageRecords'),
  );
  return {
    offset: browseInteger(
      params,
      category ? `${category}Offset` : 'offset',
      0,
      0,
    ),
    limit: browseInteger(
      params,
      category ? `${category}Limit` : 'limit',
      Math.min(defaultLimit, max),
      1,
      max,
    ),
  };
}

export function listPageQuery(request: HatRequest, context: HatContext) {
  return offsetLimit(browseQuery(request, ['offset', 'limit']), context);
}

export async function searchPageQuery(
  request: HatRequest,
  context: HatContext,
) {
  const params = browseQuery(request, [
    'query',
    'libraryId',
    'artistOffset',
    'artistLimit',
    'albumOffset',
    'albumLimit',
    'songOffset',
    'songLimit',
    'natural',
    'sortTags',
  ]);
  const { folderId, ignoredArticles, articleRevision, ...artists } =
    await browsePaging(
      params,
      context,
      'artist',
    );
  const albumPage = await browsePaging(params, context, 'album');
  const songPage = await browsePaging(params, context, 'song');
  return {
    query: params.get('query') ?? '',
    folderId,
    ignoredArticles,
    articleRevision,
    ...nameOptions(params),
    artists,
    albums: { offset: albumPage.offset, limit: albumPage.limit },
    songs: { offset: songPage.offset, limit: songPage.limit },
  };
}

export async function folderPageQuery(
  request: HatRequest,
  context: HatContext,
) {
  const params = browseQuery(request, [
    'libraryId',
    'path',
    'folderOffset',
    'folderLimit',
    'songOffset',
    'songLimit',
  ]);
  const { folderId, ignoredArticles, articleRevision, offset, limit } =
    await browsePaging(
      params,
      context,
      'folder',
    );
  const songPage = await browsePaging(params, context, 'song');
  return {
    libraryId: folderId,
    path: params.get('path') ?? '',
    ignoredArticles,
    articleRevision,
    folders: { offset, limit },
    songs: { offset: songPage.offset, limit: songPage.limit },
  };
}

export async function namePageQuery(
  request: HatRequest,
  context: HatContext,
  extended = false,
  withPersonalFilter = false,
): Promise<ArtistPageOptions> {
  const params = browseQuery(request, [
    'libraryId',
    'offset',
    'limit',
    'sort',
    'natural',
    ...(extended ? ['sortTags', 'index'] : []),
    ...(withPersonalFilter ? personalKeys : []),
  ]);
  const sort = params.get('sort') ?? 'name';
  if (sort !== 'name' && !(extended && sort === '-name')) {
    invalidField('sort', 'Invalid sort');
  }
  return {
    ...await browsePaging(params, context),
    ...(extended
      ? pageOptions(params, 'name')
      : booleanOption(params, 'natural')),
    ...(withPersonalFilter
      ? { personalFilter: personalFilter(params, context.state.user.id) }
      : {}),
  };
}

export async function playlistPageQuery(
  request: HatRequest,
  context: HatContext,
): Promise<PlaylistPageOptions> {
  const params = browseQuery(request, ['offset', 'limit', 'sort']);
  if ((params.get('sort') ?? 'name') !== 'name') {
    invalidField('sort', 'Invalid sort');
  }
  const { offset, limit, ignoredArticles, articleRevision } =
    await browsePaging(
      params,
      context,
    );
  return { offset, limit, ignoredArticles, articleRevision };
}

export function personalAlbumSort(sort: string): boolean {
  return ['frequent', 'recent'].includes(sort);
}

export function browsePageQuery(
  request: HatRequest,
  context: HatContext,
  collection: 'albums',
): Promise<AlbumPageOptions>;
export function browsePageQuery(
  request: HatRequest,
  context: HatContext,
): Promise<BrowsePageOptions>;
export async function browsePageQuery(
  request: HatRequest,
  context: HatContext,
  collection?: 'albums',
): Promise<AlbumPageOptions> {
  const params = browseQuery(request, [...songPageKeys, ...personalKeys]);
  const rawSort = params.get('sort') ?? 'name';
  const sort = rawSort.startsWith('-') ? rawSort.slice(1) : rawSort;
  const personal = collection === 'albums' && personalAlbumSort(sort);
  if (
    (!personal &&
      !['name', 'artist', 'year', 'newest', 'random'].includes(
        sort,
      )) ||
    (rawSort.startsWith('-') && (personal || sort === 'random'))
  ) {
    invalidField('sort', 'Invalid sort');
  }
  const seed = params.get('seed') ?? undefined;
  if (
    sort === 'random' ? seed === undefined || seed === '' : seed !== undefined
  ) {
    invalidField('seed', 'Seed is required only for random sort');
  }
  const genre = params.get('genre') ?? undefined;
  if (genre === '') invalidField('genre', 'Invalid genre');
  const fromYear = params.has('fromYear')
    ? browseInteger(params, 'fromYear', 0, 0)
    : undefined;
  const toYear = params.has('toYear')
    ? browseInteger(params, 'toYear', 0, 0)
    : undefined;
  if (fromYear !== undefined && toYear !== undefined && fromYear > toYear) {
    invalidField('toYear', 'Invalid year range');
  }
  return {
    sort: sort as AlbumPageOptions['sort'],
    ...(personal ? { username: context.state.user.username } : {}),
    seed,
    ...await browsePaging(params, context),
    ...pageOptions(params, sort),
    genre,
    fromYear,
    toYear,
    personalFilter: personalFilter(params, context.state.user.id),
  };
}

export async function requireSong(
  context: HatContext,
  id: string,
): Promise<SongRow> {
  const song = await context.app.library.getSong(id);
  if (song === null) fail(404, 'not_found', 'Song not found');
  return song;
}
