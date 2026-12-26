import type { HatContext, HatRequest } from '#melofon/types.ts';
import type { CleanupFileResponseHeaders } from '#protocol/cleanup.ts';
import { browseQuery } from '#melofon/browse.ts';
import { contentDigest, decodeCleanupHeader } from '#melofon/cleanup.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { wellFormedQuery } from '#melofon/input.ts';

export const disableStreaming = true;
export const rawBody = true;

export default async function cleanFile(
  request: HatRequest,
  context: HatContext,
) {
  const params = browseQuery(request, ['name']);
  if (!wellFormedQuery(new URL(request._raw.url).search)) {
    invalidField('name', 'File name is not valid UTF-8');
  }
  const { cleanupFiles } = context.app;
  const cleaned = await core(async () => {
    const name = cleanupFiles.validateName(params.get('name'));
    return await cleanupFiles.file({
      name,
      changes: decodeCleanupHeader(request.headers.get('melofon-cleanup')),
      body: request.body.stream,
      contentLength: request.headers.get('content-length'),
      contentDigest: request.headers.get('content-digest'),
      signal: request._raw.signal,
    });
  });
  return new Response(cleaned.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(cleaned.sizeBytes),
      'Content-Digest': contentDigest(cleaned.sha256),
      'Melofon-Cleanup-Audio-Unchanged': `${cleaned.audioUnchanged}`,
      'Cache-Control': 'private, no-store',
    } satisfies CleanupFileResponseHeaders,
  });
}
