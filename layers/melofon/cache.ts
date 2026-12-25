import type { ApiRoute, SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from './types.ts';

/** HTTP weak comparison, including lists and commas inside opaque tags. A
 * malformed field is ignored; it cannot turn an authorized read into a 304. */
export function matches(field: string | null, etag: string): boolean {
  if (field === null) return false;
  if (field.trim() === '*') return true;
  const tag = '(?:W/)?"[\\x21\\x23-\\x7e\\x80-\\xff]*"';
  if (!new RegExp(`^\\s*${tag}(?:\\s*,\\s*${tag})*\\s*$`).test(field)) {
    return false;
  }
  return [...field.matchAll(new RegExp(tag, 'g'))].some((match) =>
    match[0].replace(/^W\//, '') === etag.replace(/^W\//, '')
  );
}

/** Call only after authentication, query validation and resource resolution.
 * The representation key includes its version and canonical query inputs.
 * Include the returned body: lazy artwork readiness and source versions can
 * change independently of the catalog revision. Representations with personal
 * facts also vary by account and its annotation revision. Callers name their
 * route: without it, no body type fits. */
export async function catalogResponse<R extends ApiRoute = never>(
  request: HatRequest,
  revision: string,
  representation: unknown,
  body: SentResponse<NoInfer<R>>,
  personal?: HatContext,
): Promise<Response> {
  const annotationRevision = personal === undefined
    ? null
    : await personal.app.annotation.revision(personal.state.user.id);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify([revision, annotationRevision, representation, body]),
    ),
  );
  const hash = Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
  const etag = `W/"${hash}"`;
  const headers = new Headers({
    ETag: etag,
    'Cache-Control': 'private, no-cache',
  });
  if (personal) headers.set('Vary', 'Cookie, Authorization');
  return matches(request._raw.headers.get('If-None-Match'), etag)
    ? new Response(null, { status: 304, headers })
    : Response.json(body, { headers });
}
