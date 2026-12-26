import type { HatContext, HatRequest } from '#melofon/types.ts';
import type { SentResponse } from '#protocol/responses.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { wellFormedQuery } from '#melofon/input.ts';

export const disableStreaming = true;
export const rawBody = true;

export default async function putLibraryFile(
  request: HatRequest,
  context: HatContext,
) {
  const params = browseQuery(request, ['path']);
  if (!wellFormedQuery(new URL(request._raw.url).search)) {
    invalidField('path', 'File path is not valid UTF-8');
  }
  const result = await core(() =>
    context.app.libraryUpload.put({
      libraryId: request.params.id,
      path: params.get('path') ?? '',
      body: request.body.stream,
      contentLength: request.headers.get('content-length'),
      contentDigest: request.headers.get('content-digest'),
      signal: request._raw.signal,
    })
  );
  return Response.json(
    { file: result.file } satisfies SentResponse<
      'PUT /admin/libraries/{id}/files'
    >,
    {
      status: result.created ? 201 : 200,
    },
  );
}
