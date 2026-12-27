// layers/owntone/api/queue/items/add/post.ts — POST
// /api/queue/items/add?uris=…&position=&playback=&playback_from_position=&clear=&shuffle=
// uris: library:track|album|artist|playlist:<digits> or library:genre:<name>
// or library:episode:<id> as queue reads return it (Melofon's own form),
// or explicit HTTP(S) URLs (comma-separated, as httpd_jsonapi.c:2340-2349).
// The hat expands library grammar; core resolves references, prepares web facts,
// owns clear/insert/shuffle/play and emits.
// expression stays unsupported (genre plays use the genre URI); unknown id
// or genre -> 404; malformed uri or unsupported scheme -> 400.
import {
  actingAccountId,
  artistAlbums,
  badRequest,
  boolParam,
  findAlbumByWire,
  findArtistByWire,
  findPlaylistByWire,
  findSongByWire,
  intParam,
  notFound,
  playbackCommand,
  queueItemsPayload,
  sourceFrom,
} from '#owntone/payloads.ts';
import type {
  HatContext,
  HatRequest,
  QueueMediaRow,
  SongRow,
} from '#owntone/types.ts';

const ALL = 9007199254740991; // Largest exactly representable safe integer.

async function songsForUri(
  context: HatContext,
  kind: string,
  id: string,
  playlistUserId: string | null | undefined,
): Promise<SongRow[] | null> {
  const app = context.app;
  if (kind === 'track') {
    const song = await findSongByWire(app, id);
    return song === null ? null : [song];
  }
  if (kind === 'album') {
    const album = await findAlbumByWire(app, id);
    if (album === null) return null;
    return (await app.library.getAlbum(album.id))?.songs ?? null;
  }
  if (kind === 'artist') {
    const artist = await findArtistByWire(app, id);
    if (artist === null) return null;
    const songs: SongRow[] = [];
    for (const album of await artistAlbums(app, artist.id)) {
      const got = await app.library.getAlbum(album.id);
      if (got !== null) songs.push(...got.songs);
    }
    return songs;
  }
  // OwnTone's global view uses the selected account's playlist access.
  if (playlistUserId === undefined) {
    throw new Error('playlist scope is required');
  }
  const full = await findPlaylistByWire(app, id, playlistUserId);
  if (full === null) return null;
  return (
    await Promise.all(full.trackIds.map((tid) => app.library.getSong(tid)))
  ).filter((s): s is SongRow => s !== null);
}

export default async (request: HatRequest, context: HatContext) => {
  const uris = request.query.get('uris');
  if (uris === null) return badRequest(); // expression: not supported
  const references: QueueMediaRow['reference'][] = [];
  let playlistUserId: string | null | undefined;
  for (const raw of uris.split(',')) {
    const uri = raw.trim();
    const m = /^library:(track|album|artist|playlist):(\d+)$/.exec(uri);
    if (m !== null) {
      if (m[1] === 'playlist' && playlistUserId === undefined) {
        playlistUserId = await actingAccountId(context.app);
      }
      const found = await songsForUri(context, m[1], m[2], playlistUserId);
      if (found === null) return notFound();
      references.push(
        ...found.map((song) => ({ kind: 'song' as const, id: song.id })),
      );
      continue;
    }
    const episode = /^library:episode:([\w-]+)$/.exec(uri);
    if (episode !== null) {
      references.push({ kind: 'episode', id: episode[1] });
      continue;
    }
    const g = /^library:genre:(.+)$/.exec(uri);
    if (g !== null) {
      const found = await context.app.library.songsByGenre(g[1], {
        size: ALL,
        offset: 0,
      });
      if (found.length === 0) return notFound();
      references.push(
        ...found.map((song) => ({ kind: 'song' as const, id: song.id })),
      );
      continue;
    }
    if (/^https?:\/\//i.test(uri)) {
      references.push({ kind: 'url', url: uri });
      continue;
    }
    return badRequest();
  }

  const rawPosition = request.query.get('position');
  const position = rawPosition === null ? undefined : intParam(rawPosition);
  if (position === null) return badRequest();
  const rawFrom = request.query.get('playback_from_position');
  const playbackFromPosition = rawFrom === null ? undefined : intParam(rawFrom);
  if (playbackFromPosition === null) return badRequest();
  const shuffleParam = request.query.get('shuffle');

  return playbackCommand(async () => {
    const added = await context.app.playback.queueAddReferences(references, {
      position,
      playbackFromPosition,
      play: request.query.get('playback') === 'start',
      clear: boolParam(request.query.get('clear')),
      shuffle: shuffleParam === null ? undefined : boolParam(shuffleParam),
    }, sourceFrom(request));

    const queue = context.app.playback.queueView();
    const positions = new Map(
      queue.items.map((entry, position) => [entry.id, position]),
    );
    return {
      version: queue.version,
      count: added.length,
      items: await queueItemsPayload(context.app, added, positions),
    };
  }, (result) => result);
};
