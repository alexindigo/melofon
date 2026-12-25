import type { HatContext, HatRequest } from './types.ts';
import { fail } from './errors.ts';

export const disableStreaming = true;

export async function hasBodyBytes(
  stream: ReadableStream<Uint8Array> | null,
): Promise<boolean> {
  if (stream === null) return false;
  for await (const chunk of stream) {
    if (chunk.byteLength !== 0) return true;
  }
  return false;
}

export default async function json(request: HatRequest, context: HatContext) {
  if (
    context.meta.rawBody ||
    context.miss !== undefined ||
    !['POST', 'PUT', 'PATCH'].includes(request.method)
  ) return;
  const max = Number(
    await context.app.state.getTyped(
      context.meta.jsonMaxBytesSetting ?? 'melofon.jsonMaxBytes',
    ),
  );
  const length = request.headers.get('content-length');
  if (length !== null && Number(length) > max) {
    fail(413, 'too_large', 'Request body is too large');
  }
  const contentType = request.headers.get('content-type');
  if (
    contentType === null && context.meta.allowEmptyJsonBody &&
    !await hasBodyBytes(request.body.stream)
  ) {
    context.state.json = {};
    return;
  }
  if (contentType?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    fail(
      415,
      'unsupported_media_type',
      'Content-Type must be application/json',
    );
  }
  // The transform counts bytes before bytes() buffers them, including chunked
  // requests with no Content-Length. Pathfinder applies queued transforms to
  // both stream and accessor consumption (router.ts RequestBody.#composed).
  let size = 0;
  request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > max) fail(413, 'too_large', 'Request body is too large');
        controller.enqueue(chunk);
      },
    }),
  );
  const bytes = await request.body.bytes();
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    );
  } catch {
    fail(400, 'not_json', 'Body must be a JSON object');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    fail(400, 'not_json', 'Body must be a JSON object');
  }
  context.state.json = parsed as Record<string, unknown>;
}
