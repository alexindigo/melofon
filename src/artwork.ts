// Core owns resolution, budgets, admission and disposable derived image bytes.
// Hats translate unknown/placeholder/image into their own protocol responses.
import { decodeBase64 } from '@std/encoding/base64';
import type { Library, PageCovers } from './library.ts';
import type { Playlists } from './playlists.ts';
import type { State } from './state.ts';
import {
  artworkSourceMaxBytes,
  DEFAULT_ARTWORK_SOURCE_MEGABYTES,
  imageHash,
  readImage,
} from './images.ts';
import { imageHeader, withinPixels } from './image-header.ts';
import {
  animatedImage,
  imagePixels,
  playlistImage,
  resizeImage,
} from './media.ts';
import { createArtworkCache } from './artwork-cache.ts';
import {
  listFolderNow,
  listFolderToShow,
  type ListLibraryFolder,
} from './library-files.ts';
import type { Podcasts } from './podcasts.ts';
import {
  type ArtworkImage,
  type ArtworkReader,
  type ArtworkSourcePage,
  createArtworkSources,
  type DescribedImage,
} from './artwork-sources.ts';
import type { Store } from './store/index.ts';
import type { ArtworkPreview } from './store/artwork.ts';
import type { createRadio, StationCover } from './radio.ts';
import { createRadioArtwork, RADIO_TILE_REVISION } from './radio-artwork.ts';
import { type ArtworkQueue, createArtworkViews } from './artwork-views.ts';
import type { Notify } from './notify.ts';
import { scopedLog } from './logging.ts';

export type ArtworkRef = {
  kind: 'song' | 'album' | 'artist' | 'playlist' | 'podcast' | 'radio';
  id: string;
};
export interface ArtworkDescriptor {
  sourceHash: string;
  version: string;
  sourceKind:
    | 'embedded'
    | 'album-file'
    | 'album-candidate'
    | 'artist-photo'
    | 'playlist'
    | 'podcast'
    | 'radio-upload'
    | 'radio-stream'
    | 'radio-name';
  /** Original dimensions, not rendition dimensions; null for unknown headers. */
  width: number | null;
  height: number | null;
  mime: string;
  thumbHash?: string | null;
  dominantColor?: string | null;
}
export type ArtworkDescription = { kind: 'unknown' | 'missing' } | {
  kind: 'image';
  descriptor: ArtworkDescriptor;
};
export type ArtworkSnapshot = { kind: 'unknown' } | { kind: 'missing' } | {
  kind: 'image';
  descriptor: ArtworkDescriptor;
  bytes: Uint8Array;
};
export type ArtworkResult = { kind: 'unknown' } | {
  kind: 'placeholder';
  response: Response;
} | {
  kind: 'image';
  descriptor: ArtworkDescriptor;
  /** Fallback bytes are valid, but must not make a transient failure immutable. */
  rendition: 'original' | 'resized' | 'fallback';
  response: Response;
};
export type ArtworkPixels = { kind: 'unknown' | 'unavailable' } | {
  kind: 'pixels';
  descriptor: ArtworkDescriptor;
  width: number;
  height: number;
  /** Packed, straight (not premultiplied) RGBA; independent of native memory. */
  rgba: Uint8Array;
};
interface Options {
  size?: number;
  username?: string;
}
interface DescribeOptions extends Pick<Options, 'username'> {
  /** For whoever acts on the answer. Told of items for which something could
   * not be read, so that another picture may belong to them, or could not be
   * stored. The answer waits until what was read is stored. */
  uncertain?: (ref: ArtworkRef) => void;
  /** For whoever announces the answer: settles once it is stored, or could not
   * be. The answer does not wait for it. */
  stored?: (done: Promise<void>) => void;
}
type Image = ArtworkImage;
interface Collage {
  id: string;
  changedAtMs: number;
  /** The albums whose covers it shows, in their order. */
  albumIds: string[];
}
type Source<T> = T & { sourceKind: ArtworkDescriptor['sourceKind'] };
interface Policy {
  maxBytes: number;
  maxPixels: number;
  quality: number;
}

/** An item whose picture is drawn here. */
export interface DrawnRef extends ArtworkRef {
  kind: 'playlist' | 'radio';
}

export interface ArtworkService {
  /** Tells of every new picture which was drawn, whoever asked for it. */
  onDrawn(listener: (ref: DrawnRef) => void): () => void;
  /** Existing cover bytes only; never decode or fill a miss. */
  cachedCover(
    ref: { kind: 'song' | 'radio' | 'podcast'; id: string },
  ): Promise<ArtworkImage | null>;
  /** A real artist photo, never the first-album artwork fallback. */
  hasArtistPhoto(id: string): Promise<boolean>;
  /** Plain facts and owned encoded bytes from one authorized source resolution. */
  snapshot(
    ref: ArtworkRef,
    options?: Pick<Options, 'username'>,
  ): Promise<ArtworkSnapshot>;
  describe(
    ref: ArtworkRef,
    options?: DescribeOptions,
  ): Promise<ArtworkDescription>;
  /** The same descriptions in the same order, for everything one reply shows.
   * They are resolved together, whatever their number. Only the first few
   * collages which were never drawn are drawn, the others are missing yet. */
  describePage(
    refs: readonly ArtworkRef[],
    options?: DescribeOptions,
  ): Promise<ArtworkDescription[]>;
  /** Native playback only: copied queue-held facts, with a coalesced recheck. */
  lastKnown(refs: readonly ArtworkRef[]): Promise<ArtworkDescription[]>;
  followQueues(readQueues: () => readonly ArtworkQueue[], notify: Notify): void;
  /** Lifecycle/test synchronization, never a request's freshness barrier. */
  idle(): Promise<void>;
  close(): Promise<void>;
  /** First-frame aspect fit, no upscale; never encoded bytes or a stand-in tile.
   * For previews: waits until the facts of the picture are stored. */
  pixels(
    ref: ArtworkRef,
    options: Options & { size: number },
  ): Promise<ArtworkPixels>;
  /** Strings adapt legacy catalog ids and pl- playlist aliases. */
  get(id: string | ArtworkRef, options?: Options): Promise<ArtworkResult>;
  /** HTTP-native convenience for OwnTone: unknown is 404, never error 70. */
  cover(id: string | ArtworkRef, options?: Options): Promise<Response>;
  /** The missing-cover tile, for callers with no cover concept (getAvatar). */
  placeholder(): Response;
}

// 128×128 solid gray PNG (generated with ffmpeg), the missing-cover tile.
const PLACEHOLDER_PNG = decodeBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAACXBIWXMAAAABAAAAAQBPJcTWAAABL0lEQVR4nO3RQQ0AIAzAQEhQNf/CJuMe9BQ06Z2ZE+fpgN81AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgC2iRAqzfkgj2AAAAAElFTkSuQmCC',
);

const playlistKey = (id: string) => `playlist:${id}`;
const stationKey = (id: string) => `radio-name:${id}`;
const drawnRef = (key: string): DrawnRef => ({
  kind: key.startsWith(playlistKey('')) ? 'playlist' : 'radio',
  id: key.slice(key.indexOf(':') + 1),
});
/** Collages which one page draws, its first ones. Each takes a while, and nobody
 * waits for more: the background draws the others and announces them. */
const DRAWN_ON_PAGE = 4;

function placeholder(): Response {
  return new Response(PLACEHOLDER_PNG as unknown as BodyInit, {
    headers: { 'content-type': 'image/png' },
  });
}

export function createArtwork(library: Library, options: {
  state?: Pick<State, 'declare' | 'getTyped'>;
  dataDir?: string;
  playlists?: Playlists;
  podcasts?: Pick<Podcasts, 'cover' | 'coverPaths'>;
  radio?: Pick<ReturnType<typeof createRadio>, 'covers'>;
  facts?: Store['artwork'];
  /** Native processing port, also lets admission be exercised deterministically. */
  resize?: typeof resizeImage;
  pixels?: typeof imagePixels;
} = {}): ArtworkService {
  const concurrent = Math.max(2, Math.floor(navigator.hardwareConcurrency / 2));
  const defaults: Record<string, number> = {
    jpegQuality: 75,
    maxSourceMegabytes: DEFAULT_ARTWORK_SOURCE_MEGABYTES,
    maxPixels: 64000000,
    maxConcurrentResizes: concurrent,
    maxQueuedResizes: concurrent * 2,
    cacheMegabytes: 100,
    playlistTileSize: 300,
    radioTileSize: 512,
    radioTileCharacters: 512,
  };
  for (const [name, value] of Object.entries(defaults)) {
    options.state?.declare(`artwork.${name}`, {
      type: name === 'cacheMegabytes' || name === 'maxSourceMegabytes'
        ? 'number'
        : 'integer',
      minimum:
        ['cacheMegabytes', 'maxSourceMegabytes', 'maxQueuedResizes'].includes(
            name,
          )
          ? 0
          : 1,
      ...(name === 'jpegQuality' ? { maximum: 100 } : {}),
      ...(name === 'radioTileSize' ? { minimum: 64, maximum: 2048 } : {}),
      default: value,
    });
  }
  const setting = async (key: string) =>
    Number(await options.state?.getTyped(`artwork.${key}`) ?? defaults[key]);
  const log = scopedLog('artwork');
  const cache = createArtworkCache(
    options.dataDir ? `${options.dataDir}/cache/images` : undefined,
  );
  const drawn = new Set<(ref: DrawnRef) => void>();
  const sources = createArtworkSources(
    options.facts,
    cache,
    async () => await setting('cacheMegabytes') * 1024 * 1024,
    (key) => {
      for (const listener of drawn) listener(drawnRef(key));
    },
    (error) => log.event('artwork_facts_failed', { error }),
  );
  const radioTile = createRadioArtwork();
  let active = 0;
  const waiting: (() => void)[] = [];
  async function admitted<T>(job: () => Promise<T>): Promise<T | null> {
    const limit = await setting('maxConcurrentResizes');
    const queued = await setting('maxQueuedResizes');
    if (active >= limit) {
      if (waiting.length >= queued) return null;
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else active++;
    try {
      return await job();
    } finally {
      active--;
      const currentLimit = await setting('maxConcurrentResizes');
      while (active < currentLimit && waiting.length) {
        active++;
        waiting.shift()!();
      }
    }
  }

  /** Unknown stations have no entry. */
  async function stations<T extends DescribedImage>(
    ids: readonly string[],
    maxBytes: number,
    reader: ArtworkReader<T>,
  ): Promise<Map<string, StationCover<Source<T>>>> {
    return !ids.length || !options.radio
      ? new Map()
      : await options.radio.covers(
        ids,
        maxBytes,
        async (image) => ({
          ...await reader.held(image),
          sourceKind: image.sourceKind,
        }),
        reader.uncertain,
      );
  }
  /** Its own cover, or else a tile with its name. */
  async function stationImage<T extends DescribedImage>(
    id: string,
    { name, streamUrl, cover }: StationCover<Source<T>>,
    maxBytes: number,
    reader: ArtworkReader<T>,
  ): Promise<Source<T> | null> {
    if (cover) return cover;
    const size = await setting('radioTileSize');
    const characters = await setting('radioTileCharacters');
    if (size * size > await setting('maxPixels')) return null;
    const stamp = JSON.stringify([
      RADIO_TILE_REVISION,
      name,
      streamUrl,
      size,
      characters,
    ]);
    const generated = await reader.generated(
      stationKey(id),
      stamp,
      async () => {
        try {
          const bytes = await admitted(() =>
            radioTile(name, streamUrl, size, characters)
          );
          return bytes && bytes.length <= maxBytes
            ? { bytes, format: 'image/png' }
            : null;
        } catch {
          return null;
        }
      },
    );
    return generated && generated.facts.byteLength <= maxBytes
      ? { ...generated, sourceKind: 'radio-name' }
      : null;
  }

  /** The reader decides whether the result has the image or describes it. */
  async function resolve<T extends DescribedImage>(
    id: string,
    maxBytes: number,
    reader: ArtworkReader<T>,
    from: PageCovers | ListLibraryFolder,
    kind?: ArtworkRef['kind'],
    podcasts?: ReadonlyMap<string, string | null>,
  ): Promise<Source<T> | null | 'unknown'> {
    const unreadable = () => reader.uncertain(id);
    const page = typeof from === 'function' ? undefined : from;
    const pageOf = (ids: Parameters<Library['pageCovers']>[0]) =>
      typeof from === 'function'
        ? library.pageCovers(ids, from, unreadable)
        : from;
    if (kind === 'radio' || !kind && id.startsWith('radio-')) {
      const station = (await stations([id], maxBytes, reader)).get(id);
      return station
        ? await stationImage(id, station, maxBytes, reader)
        : 'unknown';
    }
    if (!kind || kind === 'podcast') {
      const podcast = await options.podcasts?.cover(
        id,
        maxBytes,
        reader.file,
        podcasts,
      );
      if (podcast !== undefined && podcast !== 'unknown') {
        return podcast && { ...podcast, sourceKind: 'podcast' };
      }
      if (kind === 'podcast') return 'unknown';
    }
    const asSong = !kind || kind === 'song';
    const asAlbum = !kind || kind === 'album';
    if (!page && asSong) {
      const song = await library.songCover(id, maxBytes, reader.file);
      if (song) {
        if (song.image !== null) {
          return { ...song.image, sourceKind: 'embedded' };
        }
        return song.albumId === null
          ? null
          : await resolve(song.albumId, maxBytes, reader, from, 'album');
      }
      if (kind === 'song') return 'unknown';
    }
    // The same facts as for a page, never the album with all its songs.
    const covers = page ?? (asAlbum ? await pageOf({ albums: [id] }) : null);
    const song = covers && asSong ? await covers.getSong(id) : null;
    if (covers && song) {
      const own = await covers.embeddedCover(
        id,
        maxBytes,
        reader.file,
      );
      if (own !== null) return { ...own, sourceKind: 'embedded' };
      return song.albumId === null
        ? null
        : await resolve(song.albumId, maxBytes, reader, covers, 'album');
    }
    if (covers && asAlbum && await covers.getAlbum(id)) {
      const path = await covers.albumCoverPath(id);
      if (path !== null) {
        try {
          const image = await reader.file(
            path,
            'image-v1',
            async () => {
              const bytes = await readImage(path, maxBytes);
              return bytes
                ? {
                  bytes,
                  format: path.toLowerCase().endsWith('.png')
                    ? 'image/png'
                    : path.toLowerCase().endsWith('.webp')
                    ? 'image/webp'
                    : 'image/jpeg',
                }
                : null;
            },
          );
          if (image) return { ...image, sourceKind: 'album-file' };
        } catch {
          /* Vanished/unreadable sources fall through the same chain. */
        }
      }
      const embedded = await covers.embeddedCover(
        id,
        maxBytes,
        reader.file,
      );
      if (embedded !== null) return { ...embedded, sourceKind: 'embedded' };
      const candidate = await covers.candidateCover(
        id,
        maxBytes,
        reader.file,
      );
      return candidate && { ...candidate, sourceKind: 'album-candidate' };
    }
    if (!kind || kind === 'artist') {
      const artists = await pageOf({ artists: [id] });
      const artist = await artists.getArtist(id);
      if (!artist) return 'unknown';
      const photo = await artists.artistPhoto(id, maxBytes, reader.file);
      if (photo) return { ...photo, sourceKind: 'artist-photo' };
      return artist.firstAlbumId === null ? null : await resolve(
        artist.firstAlbumId,
        maxBytes,
        reader,
        artists,
        'album',
      );
    }
    return 'unknown';
  }

  const response = (image: Image, cacheStatus?: string) =>
    new Response(image.bytes as unknown as BodyInit, {
      headers: {
        'content-type': image.format,
        ...(cacheStatus ? { 'x-artwork-cache': cacheStatus } : {}),
      },
    });
  /** The playlists of these which this person may see, with the albums which
   * their collages show. Nothing is read of any other. */
  async function collages(
    ids: readonly string[],
    username: string | undefined,
  ): Promise<Map<string, Collage>> {
    if (!username || !options.playlists) return new Map();
    const lists = await options.playlists.collageSources(username, ids);
    return new Map(
      await Promise.all([...lists].map(async ([id, list]) => {
        // Hash-based random sampling is stable for this revision (and across
        // restarts).
        const ranked = await Promise.all(list.albumIds.map(async (albumId) => ({
          id: albumId,
          rank: await imageHash(
            new TextEncoder().encode(`${id}:${list.changedAtMs}:${albumId}`),
          ),
        })));
        ranked.sort((a, b) => a.rank.localeCompare(b.rank));
        const albumIds = ranked.slice(0, 4).map((album) => album.id);
        return [id, { ...list, id, albumIds }] as const;
      })),
    );
  }
  /** The covers in this collage, and its key. */
  async function collageOf<T extends DescribedImage>(
    { id, changedAtMs, albumIds }: Collage,
    { maxBytes, maxPixels }: Policy,
    reader: ArtworkReader<T>,
    covers: PageCovers,
  ) {
    const images: T[] = [];
    for (const album of albumIds) {
      const image = await resolve(album, maxBytes, reader, covers, 'album');
      if (
        image && image !== 'unknown' && withinPixels(image.facts, maxPixels)
      ) images.push(image);
    }
    if (!images.length) return null;
    const tileSize = 2 * await setting('playlistTileSize');
    if (tileSize > maxPixels / tileSize) return null;
    const hashes = images.map((image) => image.facts.sourceHash);
    const key = `${await imageHash(
      new TextEncoder().encode(
        `playlist-v1:${id}:${changedAtMs}:${tileSize}:${hashes.join(':')}`,
      ),
    )}.png`;
    return { images, tileSize, key };
  }
  async function drawnCollage(
    list: Collage,
    rules: Policy,
    reader: ArtworkReader<Image & DescribedImage>,
    covers: PageCovers,
  ): Promise<Source<Image & DescribedImage> | null> {
    const wanted = await collageOf(list, rules, reader, covers);
    if (wanted === null) return null;
    const { images, tileSize, key } = wanted;
    const limit = await setting('cacheMegabytes') * 1024 * 1024;
    const image = await reader.generated(
      playlistKey(list.id),
      key,
      async () => {
        let bytes = await cache.get(key, limit);
        if (!bytes) {
          try {
            bytes = await admitted(() =>
              playlistImage(images.map((image) => image.bytes), tileSize)
            );
          } catch {
            return null;
          }
          if (!bytes) return null;
          await cache.put(key, bytes, limit);
        }
        return { bytes, format: 'image/png' };
      },
    );
    return image && { ...image, sourceKind: 'playlist' };
  }
  async function playlist(
    id: string,
    username: string | undefined,
    rules: Policy,
    reader: ArtworkReader<Image & DescribedImage>,
    listFolder: ListLibraryFolder,
  ): Promise<Source<Image & DescribedImage> | null | 'unknown'> {
    const list = (await collages([id], username)).get(id);
    if (!list) return 'unknown';
    const covers = await library.pageCovers(
      { albums: list.albumIds },
      listFolder,
    );
    return await drawnCollage(list, rules, reader, covers);
  }

  async function policy(): Promise<Policy> {
    return {
      maxBytes: await artworkSourceMaxBytes(options.state),
      maxPixels: await setting('maxPixels'),
      quality: await setting('jpegQuality'),
    };
  }
  async function snapshot(
    ref: string | ArtworkRef,
    opts: Options,
    rules: Policy,
    listFolder: ListLibraryFolder,
    rely?: (stored: Promise<void>) => void,
  ): Promise<ArtworkSnapshot> {
    const reader = sources.images(rules.maxBytes, undefined, rely);
    const typed = typeof ref === 'string'
      ? ref.startsWith('pl-')
        ? { kind: 'playlist' as const, id: ref.slice(3) }
        : null
      : ref;
    const source = typed?.kind === 'playlist'
      ? await playlist(typed.id, opts.username, rules, reader, listFolder)
      : await resolve(
        typed?.id ?? ref as string,
        rules.maxBytes,
        reader,
        listFolder,
        typed?.kind,
      );
    if (source === 'unknown') return { kind: 'unknown' };
    if (source === null) return { kind: 'missing' };
    return {
      kind: 'image',
      bytes: source.bytes,
      descriptor: await previewed(await describeSource(source, rules)),
    };
  }
  /** Everything about the image itself, without its computed preview. */
  async function describeSource(
    { format, facts, sourceKind }: Source<DescribedImage>,
    rules: Policy,
  ): Promise<ArtworkDescriptor> {
    return {
      sourceHash: facts.sourceHash,
      // Bump the revision when the rendition algorithm/encoder policy changes.
      version: await imageHash(new TextEncoder().encode(
        `${facts.sourceHash}:rendition-v1:${rules.quality}:${rules.maxPixels}`,
      )),
      sourceKind,
      width: facts.width,
      height: facts.height,
      mime: format,
    };
  }
  const withPreview = (
    descriptor: ArtworkDescriptor,
    preview?: ArtworkPreview | null,
  ): ArtworkDescriptor => ({
    ...descriptor,
    thumbHash: preview?.thumbHash ?? null,
    dominantColor: preview?.dominantColor ?? null,
  });
  const previewed = async (descriptor: ArtworkDescriptor) =>
    withPreview(
      descriptor,
      await options.facts?.preview(descriptor.sourceHash),
    );
  /** From the stored facts; an image is read only if it was never seen. */
  async function describe(
    ref: ArtworkRef,
    opts: DescribeOptions = {},
  ): Promise<ArtworkDescription> {
    // A single song, album or artist needs less than a page of one. Only a page
    // tells when it is stored.
    if (
      opts.uncertain || opts.stored ||
      !['song', 'album', 'artist'].includes(ref.kind)
    ) {
      return (await describePage([ref], opts))[0];
    }
    const rules = await policy();
    const source = await resolve(
      ref.id,
      rules.maxBytes,
      sources.descriptions(rules.maxBytes),
      listFolderToShow,
      ref.kind,
    );
    if (source === 'unknown') return { kind: 'unknown' };
    if (source === null) return { kind: 'missing' };
    return {
      kind: 'image',
      descriptor: await previewed(await describeSource(source, rules)),
    };
  }
  /** Looks up together what is known about the pictures of these covers.
   * `collageAlbums` are shown in collages, `files` as they are. */
  async function knowCovers(
    page: ArtworkSourcePage,
    ids: { songs: string[]; albums: string[]; artists: string[] },
    collageAlbums: readonly string[],
    files: readonly string[],
    listFolder: ListLibraryFolder,
  ): Promise<PageCovers> {
    const albums = [...new Set([...ids.albums, ...collageAlbums])];
    const covers = await library.pageCovers({ ...ids, albums }, listFolder);
    await page.know('embedded-v1', covers.songPaths());
    const photos = await covers.artistPhotoPaths();
    await page.know('image-v1', [...photos.values()].flat());
    const withoutPhoto = [...photos].flatMap(([id, paths]) =>
      paths.some((path) => page.hasImage('image-v1', path)) ? [] : [id]
    );
    const firstAlbums = await Promise.all(
      withoutPhoto.map(async (id) =>
        (await covers.getArtist(id))?.firstAlbumId ?? []
      ),
    );
    // Only an album which is shown, itself or for a song or artist without a
    // picture of their own, is worth a look into its folders.
    await page.know('image-v1', [
      ...files,
      ...await covers.imagePaths([
        ...new Set([
          ...albums,
          ...covers.albumsOfSongs((path) =>
            !page.hasImage('embedded-v1', path)
          ),
          ...firstAlbums.flat(),
        ]),
      ]),
    ]);
    return covers;
  }
  /** The same reader and covers, which tell afterwards whether something was in
   * doubt that this item asked them for. */
  function followed(id: string, page: ArtworkSourcePage, covers: PageCovers) {
    const keys = new Set([id]);
    const owners = new Set<string>();
    const follow = <T extends DescribedImage>(
      reader: ArtworkReader<T>,
    ): ArtworkReader<T> => ({
      ...reader,
      file(path, kind, read) {
        keys.add(`${kind}:${path}`);
        return reader.file(path, kind, read);
      },
      generated(key, stamp, read) {
        keys.add(key);
        return reader.generated(key, stamp, read);
      },
    });
    return {
      reader: follow(page.reader),
      images: follow(page.images),
      covers: {
        ...covers,
        getAlbum(id: string) {
          owners.add(id);
          return covers.getAlbum(id);
        },
        getArtist(id: string) {
          owners.add(id);
          return covers.getArtist(id);
        },
      },
      uncertain: () =>
        [...owners].some((id) => covers.uncertain(id)) ||
        [...keys].some((key) => page.uncertain(key)),
    };
  }
  /** Different items. Their whole chain is read in sets, whatever their
   * number. */
  async function describeSets(
    refs: readonly ArtworkRef[],
    { username, uncertain, stored }: DescribeOptions,
  ): Promise<ArtworkDescription[]> {
    const rules = await policy();
    const ids = (kind: ArtworkRef['kind']) =>
      refs.filter((ref) => ref.kind === kind).map((ref) => ref.id);
    using page = sources.page(rules.maxBytes);
    const lists = await collages(ids('playlist'), username);
    await page.know('playlist', [...lists.keys()]);
    const radio = await stations(ids('radio'), rules.maxBytes, page.reader);
    await page.know('radio-name', [...radio.keys()]);
    const podcasts = await options.podcasts?.coverPaths(ids('podcast'));
    const covers = await knowCovers(
      page,
      { songs: ids('song'), albums: ids('album'), artists: ids('artist') },
      [...lists.values()].flatMap((list) => list.albumIds),
      [...podcasts?.values() ?? []].flatMap((path) => path ?? []),
      // Whoever acts on the answer needs one which is not older than the question.
      uncertain ? listFolderNow : listFolderToShow,
    );
    const items = refs.map(({ id }) => followed(id, page, covers));
    async function find(
      { kind, id }: ArtworkRef,
      { reader, covers }: ReturnType<typeof followed>,
    ): Promise<Source<DescribedImage> | null | 'unknown' | 'not drawn'> {
      if (kind === 'radio') {
        const station = radio.get(id);
        return station
          ? await stationImage(id, station, rules.maxBytes, reader)
          : 'unknown';
      }
      if (kind !== 'playlist') {
        return await resolve(
          id,
          rules.maxBytes,
          reader,
          covers,
          kind,
          podcasts,
        );
      }
      const list = lists.get(id);
      if (!list) return 'unknown';
      const wanted = await collageOf(list, rules, reader, covers);
      if (wanted === null) return null;
      const before = page.generatedBefore(playlistKey(id), wanted.key);
      return before ? { ...before, sourceKind: 'playlist' } : 'not drawn';
    }
    const looked = await Promise.all(refs.map((ref, i) => find(ref, items[i])));
    const toDraw = new Set(
      refs.filter((_, i) => looked[i] === 'not drawn').slice(0, DRAWN_ON_PAGE),
    );
    const found = await Promise.all(refs.map(async (ref, i) => {
      let source = looked[i];
      if (source === 'not drawn') {
        const { reader, images, covers } = items[i];
        // Only this reads the covers themselves.
        source = toDraw.has(ref)
          ? await drawnCollage(lists.get(ref.id)!, rules, images, covers)
          : null;
        if (!toDraw.has(ref)) reader.uncertain(ref.id);
      }
      return source && source !== 'unknown'
        ? await describeSource(source, rules)
        : source;
    }));
    // Nobody else waits for it. If it fails the pictures are only read again.
    let saved = true;
    const saving = page.save().catch(() => {
      saved = false;
    });
    stored?.(saving);
    if (uncertain) await saving;
    const previews = await options.facts?.previews([
      ...new Set(
        found.flatMap((image) =>
          image && image !== 'unknown' ? [image.sourceHash] : []
        ),
      ),
    ]);
    for (const [i, ref] of refs.entries()) {
      if (!saved || items[i].uncertain()) uncertain?.(ref);
    }
    return found.map((image) =>
      image === 'unknown'
        ? { kind: 'unknown' }
        : image === null
        ? { kind: 'missing' }
        : {
          kind: 'image',
          descriptor: withPreview(image, previews?.get(image.sourceHash)),
        }
    );
  }
  async function describePage(
    refs: readonly ArtworkRef[],
    opts: DescribeOptions = {},
  ): Promise<ArtworkDescription[]> {
    if (!refs.length) return [];
    const key = (ref: ArtworkRef) => `${ref.kind}:${ref.id}`;
    const unique = new Map(refs.map((ref) => [key(ref), ref]));
    const descriptions = await describeSets([...unique.values()], opts);
    const described = new Map(
      [...unique.keys()].map((key, i) => [key, descriptions[i]]),
    );
    return refs.map((ref) => described.get(key(ref))!);
  }
  async function get(
    id: string | ArtworkRef,
    opts: Options = {},
  ): Promise<ArtworkResult> {
    const rules = await policy();
    const selected = await snapshot(id, opts, rules, listFolderToShow);
    if (selected.kind === 'unknown') return { kind: 'unknown' };
    if (selected.kind === 'missing') {
      return { kind: 'placeholder', response: placeholder() };
    }
    const { descriptor } = selected;
    const source = { bytes: selected.bytes, format: descriptor.mime };
    const size = opts.size ?? 0;
    const header = imageHeader(source.bytes);
    if (
      !Number.isSafeInteger(size) || size <= 0 ||
      !withinPixels(header, rules.maxPixels) ||
      header.animated && header.format !== 'gif' ||
      !header.animated && size >= Math.max(header.width, header.height)
    ) {
      return {
        kind: 'image',
        descriptor,
        rendition: 'original',
        response: response(source),
      };
    }
    const format = header.format === 'png'
      ? 'png'
      : header.format === 'gif' && header.animated
      ? 'webp'
      : 'jpeg';
    const quality = rules.quality;
    const key = `${await imageHash(
      new TextEncoder().encode(
        `${descriptor.version}:${size}:${format}:${quality}`,
      ),
    )}.${format}`;
    const limit = await setting('cacheMegabytes') * 1024 * 1024;
    const cached = await cache.get(key, limit);
    if (cached) {
      return {
        kind: 'image',
        descriptor,
        rendition: 'resized',
        response: response({ bytes: cached, format: `image/${format}` }, 'hit'),
      };
    }
    try {
      const ratio = Math.min(1, size / Math.max(header.width, header.height));
      const bytes = await admitted(() =>
        format === 'webp'
          ? animatedImage(source.bytes, size, quality)
          : (options.resize ?? resizeImage)(
            source.bytes,
            Math.max(1, Math.floor(header.width * ratio)),
            Math.max(1, Math.floor(header.height * ratio)),
            format as 'png' | 'jpeg',
            quality,
          )
      );
      // An encoder returning a flattened/invalid animation is a failed resize.
      if (bytes && (format !== 'webp' || imageHeader(bytes)?.animated)) {
        await cache.put(key, bytes, limit);
        return {
          kind: 'image',
          descriptor,
          rendition: 'resized',
          response: response({ bytes, format: `image/${format}` }, 'miss'),
        };
      }
    } catch { /* Navidrome resize.go: failed resize serves original bytes. */ }
    return {
      kind: 'image',
      descriptor,
      rendition: 'fallback',
      response: response(source),
    };
  }
  let viewNotify: Notify | undefined;
  const views = createArtworkViews({
    describePage,
    changed(ids) {
      const players = ids.map(String);
      viewNotify?.emit(
        ['queue', 'player', 'nowPlaying'],
        { queue: players, player: players },
        'all',
      );
    },
    log,
  });
  return {
    onDrawn(listener) {
      drawn.add(listener);
      return () => void drawn.delete(listener);
    },
    async cachedCover(ref) {
      const maxBytes = await artworkSourceMaxBytes(options.state);
      const image = ref.kind === 'radio'
        ? (await options.radio?.covers(
          [ref.id],
          maxBytes,
          (image) => Promise.resolve(image),
        ))?.get(ref.id)?.cover
        : ref.kind === 'podcast'
        ? await options.podcasts?.cover(
          ref.id,
          maxBytes,
          sources.cachedFile(maxBytes),
        )
        : await resolve(
          ref.id,
          maxBytes,
          {
            ...sources.images(maxBytes),
            file: sources.cachedFile(maxBytes),
          },
          listFolderToShow,
          'song',
        );
      return image && image !== 'unknown' ? image : null;
    },
    async hasArtistPhoto(id) {
      const maxBytes = await artworkSourceMaxBytes(options.state);
      return !!await library.artistPhoto(
        id,
        maxBytes,
        sources.descriptions(maxBytes).file,
      );
    },
    placeholder,
    snapshot: async (ref, opts = {}) =>
      await snapshot(ref, opts, await policy(), listFolderToShow),
    describe,
    describePage,
    lastKnown: views.lastKnown,
    followQueues(readQueues, notify) {
      viewNotify = notify;
      views.followQueues(readQueues, notify);
    },
    async idle() {
      await views.idle();
      await sources.idle();
      await views.idle();
    },
    async close() {
      await views.close();
      await sources.idle();
    },
    async pixels(ref, opts) {
      const rules = await policy();
      const relied: Promise<void>[] = [];
      const selected = await snapshot(
        ref,
        opts,
        rules,
        listFolderNow,
        (stored) => relied.push(stored),
      );
      await Promise.all(relied);
      if (selected.kind === 'unknown') return selected;
      if (selected.kind === 'missing') return { kind: 'unavailable' };
      const header = imageHeader(selected.bytes);
      if (
        !Number.isSafeInteger(opts.size) || opts.size <= 0 ||
        selected.bytes.length > rules.maxBytes ||
        !withinPixels(header, rules.maxPixels)
      ) return { kind: 'unavailable' };
      const ratio = Math.min(
        1,
        opts.size / Math.max(header.width, header.height),
      );
      const width = Math.max(1, Math.floor(header.width * ratio));
      const height = Math.max(1, Math.floor(header.height * ratio));
      try {
        const rgba = await admitted(() =>
          (options.pixels ?? imagePixels)(selected.bytes, width, height)
        );
        return rgba
          ? {
            kind: 'pixels',
            descriptor: selected.descriptor,
            width,
            height,
            rgba,
          }
          : { kind: 'unavailable' };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    get,
    async cover(id, opts) {
      const result = await get(id, opts);
      return result.kind === 'unknown'
        ? new Response(null, { status: 404 })
        : result.response;
    },
  };
}
