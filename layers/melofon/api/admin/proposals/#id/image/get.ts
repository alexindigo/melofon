import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { matches } from '#melofon/cache.ts';
import { core, fail } from '#melofon/errors.ts';

export default async function getProposalImage(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const proposal = await core(() =>
    context.app.decisions.get(request.params.id)
  );
  const image = await context.app.decisions.openImage(proposal);
  if (!image) fail(404, 'not_found', 'Proposal image not found');
  const etag = `"${proposal.imageHash}"`;
  const headers = new Headers({
    'Content-Type': image.contentType,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Vary': 'Cookie, Authorization',
    'ETag': etag,
  });
  if (matches(request.headers.get('If-None-Match'), etag)) {
    image.file.close();
    return new Response(null, { status: 304, headers });
  }
  headers.set('Content-Length', String(image.size));
  if (request.method === 'HEAD') {
    image.file.close();
    return new Response(null, { headers });
  }
  return new Response(image.file.readable, { headers });
}
