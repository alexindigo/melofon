import { posix } from 'node:path';
import { isEffectiveAdmin } from './auth.ts';
import {
  albumSummary,
  artistReference,
  artistSummary,
} from './browse-payloads.ts';
import { browseQuery } from './browse.ts';
import { matches } from './cache.ts';
import { core, fail } from './errors.ts';
import { id3v23Option } from './stream.ts';
import type { HatContext, HatRequest, SongRow } from './types.ts';

export function downloadName(value: string): string {
  return value.toWellFormed().replaceAll(/["/\\<>:*?|]/g, '_')
    .replaceAll(/\p{Cc}/gu, '_').trim().replace(/\.+$/, '') || 'download';
}

export function attachment(name: string): string {
  const safe = downloadName(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  const fallback = `attachment; filename="${ascii}"`;
  if (safe === ascii) return fallback;
  const utf8 = encodeURIComponent(safe).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${fallback}; filename*=UTF-8''${utf8}`;
}

export function archiveEntries(songs: Pick<SongRow, 'path'>[]) {
  const width = String(songs.length).length;
  return songs.map((song, index) => ({
    name: `${String(index + 1).padStart(Math.max(2, width), '0')} - ${
      downloadName(posix.basename(song.path))
    }`,
    path: song.path,
  }));
}

/** Original-file HEAD in the underlying file server skips revalidation. */
export function downloadHeadNotModified(request: Request, headers: Headers) {
  const condition = request.headers.get('If-None-Match');
  if (condition !== null) return matches(condition, headers.get('ETag') ?? '');
  const since = request.headers.get('If-Modified-Since');
  const modified = headers.get('Last-Modified');
  return since !== null && modified !== null &&
    Date.parse(modified) <= Date.parse(since);
}

export async function songDownload(request: HatRequest, context: HatContext) {
  const id3v23 = id3v23Option(browseQuery(request, ['id3']));
  const song = await context.app.library.getSong(request.params.id);
  if (song === null) fail(404, 'not_found', 'Song not found');
  let response: Response;
  try {
    response = await core(() =>
      context.app.stream.file(request._raw, song, { id3v23 })
    );
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      fail(404, 'not_found', 'Song file not found');
    }
    throw err;
  }
  if (response.status === 404) {
    await response.body?.cancel();
    fail(404, 'not_found', 'Song file not found');
  }
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-cache');
  headers.set('Content-Disposition', attachment(posix.basename(song.path)));
  if (
    request.method === 'HEAD' && response.status === 200 &&
    downloadHeadNotModified(request._raw, headers)
  ) {
    headers.delete('Content-Length');
    return new Response(null, { status: 304, headers });
  }
  return new Response(response.body, { status: response.status, headers });
}

type Collection = 'album' | 'artist' | 'playlist';

async function downloadCollection(
  context: HatContext,
  kind: Collection,
  id: string,
) {
  if (kind === 'album') {
    const result = await context.app.library.getAlbum(id);
    return result &&
      { name: albumSummary(result.album).label, songs: result.songs };
  }
  if (kind === 'artist') {
    const result = await context.app.library.getArtistSongs(
      artistReference(id),
    );
    return result &&
      { name: artistSummary(result.artist).label, songs: result.songs };
  }
  const caller = context.state.user.username;
  const access = { asAdmin: isEffectiveAdmin(context) };
  const playlist = await context.app.playlists.summary(caller, id, access);
  if (playlist === null) return null;
  const page = await context.app.playlists.songPage(caller, id, {
    offset: 0,
    limit: Number.MAX_SAFE_INTEGER,
  }, access);
  return page && { name: playlist.name, songs: page.rows };
}

export async function collectionDownload(
  request: HatRequest,
  context: HatContext,
  kind: Collection,
) {
  const id3v23 = id3v23Option(browseQuery(request, ['id3']));
  const result = await downloadCollection(context, kind, request.params.id);
  if (result === null) fail(404, 'not_found', 'Collection not found');
  const headers = {
    'Cache-Control': 'private, no-store',
    'Content-Type': 'application/zip',
    'Content-Disposition': attachment(`${downloadName(result.name)}.zip`),
  };
  // A null body makes the HTTP server advertise a known length of zero.
  if (request.method === 'HEAD') {
    return new Response(ReadableStream.from([]), { headers });
  }
  const signal = request._raw.signal;
  const zip = context.app.zip.stream(archiveEntries(result.songs), {
    id3v23,
    signal,
  });
  const body = context.app.ownResponseBody(
    zip.stream,
    () => zip.completion,
    signal,
  );
  return new Response(body.stream, { headers });
}
