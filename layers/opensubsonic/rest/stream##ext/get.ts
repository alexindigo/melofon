// layers/opensubsonic/rest/stream/get.ts — GET /rest/stream.
// app.stream selects original bytes, audio extraction or progressive MP4.
// HEAD and form POST share this handler.
// Reads do not report playback. Clients use scrobble/reportPlayback explicitly
// (OpenSubsonic stream.md; Navidrome 18205366 server/subsonic/stream.go:20-54).
import { fail, notFound } from '#opensubsonic/envelope.ts';
import { mediaReadRequest } from '#opensubsonic/media-request.ts';
import {
  intParam,
  requiredParam,
  videoSizeParam,
} from '#opensubsonic/params.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  const id = requiredParam(context, 'id');
  if (id instanceof Response) return id;
  const params = context.state.params!;
  const format = params.get('format') ?? undefined;
  const rawBitRate = params.get('maxBitRate');
  const maxBitRateKbps = rawBitRate !== null && /^\d+$/.test(rawBitRate)
    ? Number(rawBitRate)
    : undefined;
  const source = await context.app.stream.source(id);
  if (source === null) return notFound(context);
  const rawSize = params.get('size');
  const videoSize = source.isVideo && rawSize !== null &&
      context.app.stream.acceptsVideoOptions(format)
    ? videoSizeParam(rawSize)
    : undefined;
  if (videoSize === null) {
    await source.release?.();
    return fail(context, 10, 'size must be WxH');
  }
  try {
    const res = await context.app.stream.play(
      mediaReadRequest(request),
      source,
      format,
      maxBitRateKbps,
      {
        timeOffset: intParam(params, 'timeOffset', 0),
        estimateContentLength: params.get('estimateContentLength') === 'true',
        converted: params.get('converted') === 'true',
        videoSize,
      },
    );
    return res ?? fail(context, 0, 'audio extraction failed');
  } catch (error) {
    if (
      error instanceof Error && error.name === 'StreamError' &&
      'code' in error && error.code === 'invalid_video_size'
    ) return fail(context, 10, error.message);
    throw error;
  }
};
