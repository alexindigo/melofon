import { ifNoneMatch } from '@std/http/etag';
import { createHash } from 'node:crypto';
import { convertedMp3Body, openId3v23Mp3 } from './id3v23.ts';

/** A weak ETag never authorizes resuming a partial response. */
export function matchesIfRange(value: string, headers: Headers): boolean {
  return value.startsWith('"')
    ? value === headers.get('etag')
    : !value.startsWith('W/') && value === headers.get('last-modified');
}

/** Ignore unsupported range syntax; null means an unsatisfiable byte range. */
export function convertedByteRange(
  raw: string,
  size: number,
): { start: number; end: number } | null | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!match || (!match[1] && !match[2])) return undefined;
  const [, first, last] = match;
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(size, Number(last) + 1) : size;
  return start < end ? { start, end } : null;
}

function convertedHeaders(
  header: Uint8Array,
  { size, ino, dev, mtime, ctime }: Deno.FileInfo,
): Headers {
  const hash = createHash('sha256')
    .update(JSON.stringify([size, ino, dev, mtime, ctime]))
    .update(header)
    .digest('base64url');
  const headers = new Headers({
    'accept-ranges': 'bytes',
    'content-type': 'audio/mpeg',
    etag: `W/"id3v23-${hash}"`,
    'x-content-type-options': 'nosniff',
  });
  if (mtime) headers.set('last-modified', mtime.toUTCString());
  return headers;
}

export function notModified(request: Request, headers: Headers): boolean {
  const etag = request.headers.get('if-none-match');
  if (etag !== null) return !ifNoneMatch(etag, headers.get('etag')!);
  const since = request.headers.get('if-modified-since');
  const modified = headers.get('last-modified');
  return since !== null && modified !== null &&
    Date.parse(modified) <= Date.parse(since);
}

/** Return null when the source can be served unchanged by the file server. */
export async function serveId3v23(
  request: Request,
  path: string,
): Promise<Response | null> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const mp3 = await openId3v23Mp3(path).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  });
  if (!mp3) return null;
  let body: ReturnType<typeof convertedMp3Body> | undefined;
  try {
    const size = mp3.totalBytes;
    const headers = convertedHeaders(mp3.header, mp3.info);
    if (notModified(request, headers)) {
      return new Response(null, { status: 304, headers });
    }
    if (request.method === 'HEAD') {
      headers.set('content-length', String(size));
      return new Response(null, { headers });
    }
    const ifRange = request.headers.get('if-range');
    const rangeHeader = request.headers.get('range');
    const range =
      rangeHeader && (ifRange === null || matchesIfRange(ifRange, headers))
        ? convertedByteRange(rangeHeader, size)
        : undefined;
    if (range === null) {
      headers.set('content-range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = range ?? { start: 0, end: size };
    headers.set('content-length', String(end - start));
    if (range) {
      headers.set('content-range', `bytes ${start}-${end - 1}/${size}`);
    }
    body = convertedMp3Body(mp3, start, end);
    return new Response(body.stream, { status: range ? 206 : 200, headers });
  } finally {
    if (!body) mp3.file.close();
  }
}
