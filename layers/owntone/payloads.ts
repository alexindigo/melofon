// layers/owntone/payloads.ts — OwnTone wire shapes and the id boundary.
// Core ids remain strings; persisted, per-kind allocations own wire identity.
// The historical hash is only a preferred number. Queue `id` is queue-local;
// `track_id` on the item is the library (wire) id.
import { legacyInteger, wireInteger } from './numbers.ts';
import type {
  AlbumRow,
  ArtistRow,
  CommandSourceRow,
  HatContext,
  HatRequest,
  OutputRow,
  PlaylistRow,
  PlaylistWithTracks,
  QueueEntryRow,
  SongRow,
} from './types.ts';

const MAX_WIRE_ID = 0x7fffffff;

export function preferredWireInt(hash: string): number {
  return Number(BigInt(`0x${hash.slice(0, 8)}`) & BigInt(MAX_WIRE_ID));
}

/** Resolve the selected stable account at use time, including after a rename. */
export async function actingAccountId(
  app: HatContext['app'],
): Promise<string | null> {
  return (await app.state.userReference('owntone.user'))?.id ?? null;
}

export interface PlaylistScope {
  userId: string | null;
  rows: PlaylistRow[];
}

/** One browse operation's own-only playlist rows. */
export async function createPlaylistScope(
  app: HatContext['app'],
): Promise<PlaylistScope> {
  const userId = await actingAccountId(app);
  return {
    userId,
    rows: userId === null ? [] : await app.playlists.listOwnedBy(userId),
  };
}

/** OwnTone's master is the loudest selected output, not the saved player
 * slider. With no members, keep the player's own level rather than borrow
 * an unrelated player's or a free speaker's volume. */
export function masterVolume(
  outputs: OutputRow[],
  playerVolume: number,
): number {
  const selected = outputs.filter((output) => output.selected);
  return selected.length
    ? selected.reduce((volume, output) => Math.max(volume, output.volume), 0)
    : playerVolume;
}

/** Provenance for a mutating command (plan command-provenance): the
 * request's peer + user-agent + X-Melofon-Client, recorded by the core
 * as lastCommand and logged as one [cmd] line. Structural mirror of
 * core's sourceFromRequest (hats never import src/). */
export function sourceFrom(request: HatRequest): CommandSourceRow {
  const userAgent = request.headers.get('user-agent') ?? undefined;
  const client = request.headers.get('x-melofon-client')?.trim();
  return {
    kind: 'http',
    ...(request.remoteAddr?.hostname !== undefined
      ? { peer: request.remoteAddr.hostname }
      : {}),
    ...(userAgent !== undefined ? { userAgent: userAgent.slice(0, 80) } : {}),
    ...(client ? { client: client.slice(0, 80) } : {}),
  };
}

type WireKind = 'track' | 'album' | 'artist' | 'playlist';
type WireLookup = (
  kind: WireKind,
  projected?: string[],
) => Promise<Record<string, number>>;

/** Allocate the projected IDs in batches, including retained queue references,
 * so collisions within a response do not depend on payload order. */
export function prepareWireIds(
  app: HatContext['app'],
  projected: {
    songs?: SongRow[];
    albums?: AlbumRow[];
    artists?: { id: string }[];
    playlists?: PlaylistRow[];
  } = {},
): WireLookup {
  const songs = projected.songs ?? [];
  const albums = projected.albums ?? [];
  const extra: Record<WireKind, string[]> = {
    track: songs.map((song) => song.id),
    album: [
      ...albums.map((album) => album.id),
      ...songs.flatMap((song) => song.albumId === null ? [] : [song.albumId]),
    ],
    artist: [
      ...(projected.artists ?? []).map((artist) => artist.id),
      ...albums.map((album) => albumArtistLabel(album).id),
    ],
    playlist: (projected.playlists ?? []).map((playlist) => playlist.id),
  };
  const pending = new Map<WireKind, Promise<Record<string, number>>>();
  return async function idsForProjection(kind, ids = []) {
    if (!pending.has(kind)) {
      pending.set(kind, wireIds(app, kind, [...extra[kind], ...ids]));
    }
    const result = await pending.get(kind)!;
    const missing = ids.filter((id) => !Object.hasOwn(result, id));
    return missing.length
      ? { ...result, ...await wireIds(app, kind, missing) }
      : result;
  };
}

/** Explicit forward facts can outlive browse rows (notably retained queue songs).
 * They get permanent identities, but never grant reverse lookup visibility. */
function wireIds(
  app: HatContext['app'],
  kind: WireKind,
  projected: string[],
): Promise<Record<string, number>> {
  if (!projected.length) return Promise.resolve({});
  const ids = [...new Set(projected)];
  return app.hatData.integerIds(
    kind,
    ids.map((id) => ({ id, preferred: preferredWireInt(id) })),
    MAX_WIRE_ID,
  );
}

/** Walk a paged namespace only for an unallocated reverse lookup. */
async function catalogRows<T>(
  page: (offset: number, size: number) => Promise<T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  const size = 1000;
  for (;;) {
    const batch = await page(rows.length, size);
    rows.push(...batch);
    if (batch.length < size) return rows;
  }
}

function wireNamespaceRows(
  app: HatContext['app'],
  kind: WireKind,
  playlistUserId?: string,
): Promise<{ id: string }[]> {
  switch (kind) {
    case 'track':
      return catalogRows((offset, size) =>
        app.library.listSongs({ offset, size })
      );
    case 'album':
      return catalogRows((offset, size) =>
        app.library.listAlbums({ sort: 'name', offset, size })
      );
    case 'artist':
      return browseArtists(app);
    case 'playlist':
      if (playlistUserId === undefined) {
        throw new Error('Missing playlist owner');
      }
      return app.playlists.listOwnedBy(playlistUserId);
  }
}

async function coreIdByWire(
  app: HatContext['app'],
  kind: WireKind,
  wire: string,
  playlistUserId?: string,
): Promise<string | null> {
  const n = wireInteger(wire, MAX_WIRE_ID);
  if (n === null) return null;
  const owner = await app.hatData.integerIdOwner(kind, n);
  if (owner !== null) return owner;

  // Saved URIs can name an entity before any payload has allocated its ID.
  // Allocate all matches together so an ambiguous preferred value stays unowned.
  const rows = await wireNamespaceRows(app, kind, playlistUserId);
  const matching = rows.map((row) => row.id)
    .filter((id) => preferredWireInt(id) === n).sort();
  await wireIds(app, kind, matching);
  return app.hatData.integerIdOwner(kind, n);
}

// SHA-256(`melofon-placeholder-artist\n${kind}`), first 32 hex characters.
const PLACEHOLDER_IDS = {
  various: '5db4f9f82609e01429419e6affafb434',
  unknown: '627a8a0ebe2d3b3284f1d4ece383dd59',
};
const PLACEHOLDER_KINDS = ['various', 'unknown'] as const;
type PlaceholderKind = typeof PLACEHOLDER_KINDS[number];
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function placeholderArtist(
  kind: PlaceholderKind,
  albumCount: number,
): ArtistRow {
  return {
    id: PLACEHOLDER_IDS[kind],
    name: kind === 'various' ? '[Various Artists]' : '[Unknown Artist]',
    albumCount,
  };
}

/** Protocol-only artist membership. All artist browse/queue/payload paths
 * use this boundary, so placeholder ids never reach real-artist queries. */
export function artistAlbums(app: HatContext['app'], id: string) {
  const kind = PLACEHOLDER_KINDS.find((kind) => PLACEHOLDER_IDS[kind] === id);
  return kind === undefined
    ? app.library.albumsByArtist(id)
    : app.library.albumsWithoutArtist(kind);
}

/** Artist roots and statistics share the same derived set. A placeholder
 * exists only while at least one album has that artist kind. */
export async function browseArtists(
  app: HatContext['app'],
): Promise<ArtistRow[]> {
  const artists = [...await app.library.listArtists()];
  for (const kind of PLACEHOLDER_KINDS) {
    const albums = await artistAlbums(app, PLACEHOLDER_IDS[kind]);
    if (albums.length > 0) artists.push(placeholderArtist(kind, albums.length));
  }
  return artists.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));
}

export const albumLabel = (album: AlbumRow) =>
  album.name ?? `[${album.folderName}]`;
export function albumsByLabel(albums: AlbumRow[]): AlbumRow[] {
  return [...albums].sort((a, b) =>
    compare(albumLabel(a), albumLabel(b)) || compare(a.id, b.id)
  );
}
export function albumArtistLabel(
  album: AlbumRow,
): { id: string; name: string } {
  if (album.artistKind === 'various' || album.artistKind === 'unknown') {
    const { id, name } = placeholderArtist(album.artistKind, 0);
    return { id, name };
  }
  return { id: album.artistId!, name: album.artistName! };
}

/** Allocations name identity; the domain owner decides current existence. */
export async function findAlbumWithSongsByWire(
  app: HatContext['app'],
  wire: string,
) {
  const id = await coreIdByWire(app, 'album', wire);
  return id === null ? null : app.library.getAlbum(id);
}

export async function findAlbumByWire(
  app: HatContext['app'],
  wire: string,
): Promise<AlbumRow | null> {
  return (await findAlbumWithSongsByWire(app, wire))?.album ?? null;
}

/** Resolve the wire identity, then recheck current catalog existence. */
export async function findSongByWire(
  app: HatContext['app'],
  wire: string,
): Promise<SongRow | null> {
  const id = await coreIdByWire(app, 'track', wire);
  return id === null ? null : app.library.getSong(id);
}

/** Wire int → artist row (null when unknown or not digits). */
export async function findArtistByWire(
  app: HatContext['app'],
  wire: string,
): Promise<ArtistRow | null> {
  const id = await coreIdByWire(app, 'artist', wire);
  if (id === null) return null;
  const kind = PLACEHOLDER_KINDS.find((kind) => PLACEHOLDER_IDS[kind] === id);
  if (kind !== undefined) {
    const albums = await artistAlbums(app, id);
    return albums.length ? placeholderArtist(kind, albums.length) : null;
  }
  return app.library.getArtist(id);
}

/** Wire int to playlist for the selected account, or null without access. */
export async function findPlaylistByWire(
  app: HatContext['app'],
  wire: string,
  userId: string | null,
): Promise<PlaylistWithTracks | null> {
  if (userId === null) return null;
  const id = await coreIdByWire(app, 'playlist', wire, userId);
  return id === null ? null : app.playlists.getOwnedBy(userId, id);
}

/** Album artist for payload building, cached per request (one getAlbum per
 * unique album id). */
export function albumArtistResolver(
  app: HatContext['app'],
  album?: AlbumRow,
) {
  const cache = new Map<
    string,
    Promise<ReturnType<typeof albumArtistLabel> | null>
  >();
  if (album) cache.set(album.id, Promise.resolve(albumArtistLabel(album)));
  return async function resolveAlbumArtist(albumId: string | null) {
    if (albumId === null) return null;
    let lookup = cache.get(albumId);
    if (lookup === undefined) {
      lookup = app.library.getAlbum(albumId).then((got) =>
        got === null ? null : albumArtistLabel(got.album)
      );
      cache.set(albumId, lookup);
    }
    return await lookup;
  };
}

export async function albumPayload(
  app: HatContext['app'],
  album: AlbumRow,
  ids: WireLookup = prepareWireIds(app),
) {
  const artist = albumArtistLabel(album);
  const [albums, artists] = await Promise.all([
    ids('album', [album.id]),
    ids('artist', [artist.id]),
  ]);
  return {
    id: String(albums[album.id]),
    name: albumLabel(album),
    name_sort: albumLabel(album), // the catalog keeps no sort names
    artist: artist.name,
    artist_id: String(artists[artist.id]),
    track_count: album.songCount,
    length_ms: album.durationMs,
    uri: `library:album:${albums[album.id]}`,
    artwork_url: `./artwork/group/${albums[album.id]}`,
  };
}

export function albumPayloads(
  app: HatContext['app'],
  albums: AlbumRow[],
) {
  const ids = prepareWireIds(app, { albums });
  return Promise.all(albums.map((album) => albumPayload(app, album, ids)));
}

export async function trackPayloads(
  app: HatContext['app'],
  songs: SongRow[],
  album?: AlbumRow,
) {
  const resolveArtist = albumArtistResolver(app, album);
  const artists = await Promise.all(
    songs.map((song) => resolveArtist(song.albumId)),
  );
  const ids = prepareWireIds(app, {
    songs,
    artists: artists.filter(
      (artist): artist is { id: string; name: string } => artist !== null,
    ),
  });
  return Promise.all(
    songs.map((song, index) => trackPayload(app, song, artists[index], ids)),
  );
}

export function artistPayloads(
  app: HatContext['app'],
  artists: ArtistRow[],
) {
  const ids = prepareWireIds(app, { artists });
  return Promise.all(artists.map((artist) => artistPayload(app, artist, ids)));
}

export function playlistPayloads(
  app: HatContext['app'],
  playlists: PlaylistRow[],
) {
  const ids = prepareWireIds(app, { playlists });
  return Promise.all(
    playlists.map((playlist) => playlistPayload(app, playlist, ids)),
  );
}

export async function trackPayload(
  app: HatContext['app'],
  song: SongRow,
  albumArtist: { id: string; name: string } | null,
  ids: WireLookup = prepareWireIds(app),
) {
  const [tracks, albums, artists] = await Promise.all([
    ids('track', [song.id]),
    ids('album', song.albumId === null ? [] : [song.albumId]),
    ids('artist', albumArtist === null ? [] : [albumArtist.id]),
  ]);
  const artist = song.artistName ??
    (song.albumId === null ? '' : placeholderArtist('unknown', 0).name);
  return {
    id: tracks[song.id],
    title: song.title ?? `[${song.fileName.replaceAll('_', ' ')}]`,
    artist,
    artist_sort: artist,
    ...(song.albumId !== null && {
      album: song.albumName ?? `[${song.albumFolderName}]`,
      album_sort: song.albumName ?? `[${song.albumFolderName}]`,
    }),
    ...(song.albumId !== null && { album_id: String(albums[song.albumId]) }),
    album_artist: albumArtist?.name ?? artist,
    album_artist_sort: albumArtist?.name ?? artist,
    ...(albumArtist !== null && {
      album_artist_id: String(artists[albumArtist.id]),
    }),
    ...(song.genre !== null && { genre: song.genre }),
    year: song.year ?? 0,
    track_number: song.track ?? 0,
    disc_number: song.disc ?? 0,
    length_ms: song.durationMs ?? 0,
    media_kind: song.isVideo ? 'musicvideo' : 'music',
    data_kind: 'file',
    path: song.path,
    uri: `library:track:${tracks[song.id]}`,
    artwork_url: `./artwork/item/${tracks[song.id]}`,
  };
}

export async function queueItemsPayload(
  app: HatContext['app'],
  entries: QueueEntryRow[],
  positions?: Map<number, number>,
) {
  const resolveArtist = albumArtistResolver(app);
  const artists = await Promise.all(
    entries.map((entry) =>
      entry.facts.kind === 'song'
        ? resolveArtist(entry.facts.song.albumId)
        : null
    ),
  );
  const ids = prepareWireIds(app, {
    songs: entries.flatMap((entry) =>
      entry.facts.kind === 'song' ? [entry.facts.song] : []
    ),
    artists: artists.filter(
      (artist): artist is { id: string; name: string } => artist !== null,
    ),
  });
  return Promise.all(
    entries.map((entry, index) =>
      queueItemPayload(
        app,
        entry,
        positions?.get(entry.id) ?? index,
        artists[index],
        ids,
      )
    ),
  );
}

type EpisodeEntry = Extract<QueueEntryRow, { facts: { kind: 'episode' } }>;

function isEpisode(entry: QueueEntryRow): entry is EpisodeEntry {
  return entry.facts.kind === 'episode';
}

/** An episode has no catalog track and its path is private, so the item names
 * neither. OwnTone lists a podcast's name as both artist and album. Home
 * Assistant restores a queue from item URIs, so the add route takes this one. */
function episodeItemPayload(
  { id, reference, facts }: EpisodeEntry,
  position: number,
) {
  const podcast = facts.artistName;
  return {
    id,
    position,
    title: facts.title ?? podcast ?? '',
    ...(podcast === null ? {} : {
      artist: podcast,
      artist_sort: podcast,
      album: podcast,
      album_sort: podcast,
    }),
    length_ms: facts.durationMs ?? 0,
    media_kind: 'podcast',
    data_kind: 'file',
    uri: `library:episode:${reference.id}`,
    artwork_url: `./artwork/podcast/${facts.channelId}`,
  };
}

export async function queueItemPayload(
  app: HatContext['app'],
  entry: QueueEntryRow,
  position: number,
  albumArtist: { id: string; name: string } | null,
  ids: WireLookup = prepareWireIds(app),
) {
  if (entry.facts.kind === 'web') {
    const facts = entry.facts;
    const uri = entry.reference.kind === 'url'
      ? entry.reference.url
      : facts.url;
    // filescanner_playlist.c:155-176: missing title uses the raw fragment,
    // otherwise filename_from_path (filescanner.c:392-402), not a catalog name.
    const hash = uri.indexOf('#'), slash = uri.lastIndexOf('/');
    const title = facts.title ??
      (hash >= 0
        ? uri.slice(hash + 1)
        : slash >= 0 && slash < uri.length - 1
        ? uri.slice(slash + 1)
        : uri);
    // OwnTone http.c:476-493 and inputs/http.c:292-294: retain the
    // station as title; interpret the first " - " only here in the hat.
    const split = facts.streamTitle?.indexOf(' - ') ?? -1;
    const album = facts.streamTitle === null
      ? null
      : split < 0
      ? facts.streamTitle
      : facts.streamTitle.slice(split + 3);
    const artist = split < 0
      ? facts.artistName
      : facts.streamTitle!.slice(0, split);
    // OwnTone httpd_jsonapi.c:2253-2287: nonpersistent items have no track_id
    // and replay their remote path instead of manufacturing a library URI.
    return {
      id: entry.id,
      position,
      title,
      ...(artist === null ? {} : {
        artist,
        artist_sort: artist,
      }),
      ...(album === null ? {} : { album, album_sort: album }),
      length_ms: facts.durationMs ?? 0,
      media_kind: 'music',
      data_kind: 'http',
      path: facts.url,
      uri,
    };
  }
  if (isEpisode(entry)) return episodeItemPayload(entry, position);
  const song = entry.facts.song;
  const track = await trackPayload(app, song, albumArtist, ids);
  return {
    // trackPayload first: its `id` is the library wire id — the queue item's
    // own `id` is queue-local and must win.
    ...track,
    id: entry.id,
    position,
    track_id: track.id,
  };
}

export function outputPayload(output: OutputRow) {
  return {
    id: output.id,
    name: output.name,
    type: output.type,
    selected: output.selected,
    has_password: output.hasPassword ?? false,
    requires_auth: output.requiresAuth ?? false,
    needs_auth_key: output.needsAuthKey ?? false,
    volume: output.volume,
    offset_ms: 0,
    format: 'pcm',
    supported_formats: ['pcm'],
  };
}

/** OwnTone artist object. track_count/length_ms are summed over the artist's
 * albums in the hat (app.library has no per-artist aggregate — thin, N+1 by
 * design at this slice's scale). */
export async function artistPayload(
  app: HatContext['app'],
  artist: ArtistRow,
  ids: WireLookup = prepareWireIds(app),
) {
  const albums = await artistAlbums(app, artist.id);
  const coverAlbum = albums[0];
  const [artists, albumIds] = await Promise.all([
    ids('artist', [artist.id]),
    ids('album', coverAlbum ? [coverAlbum.id] : []),
  ]);
  return {
    id: String(artists[artist.id]),
    name: artist.name,
    name_sort: artist.name, // the catalog keeps no sort names
    album_count: artist.albumCount,
    track_count: albums.reduce((n, a) => n + a.songCount, 0),
    length_ms: albums.reduce((n, a) => n + a.durationMs, 0),
    uri: `library:artist:${artists[artist.id]}`,
    // Artist tile: the first album's cover stands in (omitted with no albums).
    ...(coverAlbum && {
      artwork_url: `./artwork/group/${albumIds[coverAlbum.id]}`,
    }),
  };
}

/** OwnTone playlist object (plain only — no smart playlists, no folders).
 * `id` is a number like theirs; `path` carries the name (Melofon playlists
 * have no file path). */
export async function playlistPayload(
  app: HatContext['app'],
  playlist: PlaylistRow,
  lookup: WireLookup = prepareWireIds(app),
) {
  const ids = await lookup('playlist', [playlist.id]);
  return {
    id: ids[playlist.id],
    name: playlist.name,
    path: playlist.name,
    parent_id: 0,
    type: 'plain',
    smart_playlist: false,
    random: false,
    folder: false,
    item_count: playlist.songCount,
    stream_count: 0,
    uri: `library:playlist:${ids[playlist.id]}`,
  };
}

// --- Small shared bits for the route files ---

export const noContent = () => new Response(null, { status: 204 });

export const badRequest = () => new Response(null, { status: 400 });

export const notFound = () => new Response(null, { status: 404 });

export const internalError = () => new Response(null, { status: 500 });

/** OwnTone reports start failures as HTTP 500 (httpd_jsonapi.c:1997-2107).
 * Only the core's typed refusals get explanatory text; unknown errors propagate. */
export async function playbackCommand<T>(
  command: () => T | Promise<T>,
  encode: (value: T) => unknown = () => noContent(),
) {
  try {
    return encode(await command());
  } catch (error) {
    if (
      error instanceof Error && error.name === 'PlaybackError' &&
      'code' in error
    ) {
      if (error.code === 'invalid_reference') return badRequest();
      if (
        error.code === 'missing_reference' ||
        error.code === 'episode_not_downloaded'
      ) return notFound();
      const messages: Record<string, string> = {
        no_target: 'Select a speaker before playing',
        target_unavailable: 'Selected speakers are unavailable',
        playback_cancelled: 'Playback start cancelled',
        queue_limit: error.message,
      };
      const message = messages[String(error.code)];
      if (message) return new Response(message, { status: 500 });
    }
    throw error;
  }
}

/** OwnTone boolean query params: exactly "true" is true, anything else false. */
export function boolParam(value: string | null): boolean {
  return value === 'true';
}

/** Integer query param; null when missing or not an integer. */
export function intParam(value: string | null): number | null {
  return value === null ? null : legacyInteger(value);
}

/** OwnTone paging params: offset ≥ 0, limit ≥ -1 (-1 = all). 400 on junk. */
export function pagingParams(
  query: URLSearchParams,
): { offset: number; limit: number } | Response {
  const rawOffset = query.get('offset');
  const rawLimit = query.get('limit');
  const offset = rawOffset === null ? 0 : intParam(rawOffset);
  const limit = rawLimit === null ? -1 : intParam(rawLimit);
  if (offset === null || limit === null || offset < 0 || limit < -1) {
    return badRequest();
  }
  return { offset, limit };
}

/** OwnTone paging object: { items, total, offset, limit }. The caller passes
 * the FULL list (thin slice: no count queries in app.library). */
export function paged<T>(all: T[], offset: number, limit: number) {
  return {
    items: limit === -1 ? all.slice(offset) : all.slice(offset, offset + limit),
    total: all.length,
    offset,
    limit,
  };
}

/** Slice before projection so hidden rows never allocate wire IDs. */
export async function projectPage<T, U>(
  all: T[],
  paging: { offset: number; limit: number },
  project: (items: T[]) => Promise<U[]>,
) {
  const page = paged(all, paging.offset, paging.limit);
  return { ...page, items: await project(page.items) };
}
