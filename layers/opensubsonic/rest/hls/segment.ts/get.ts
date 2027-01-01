// Native manifest indexes select segments; the cache lease covers the response
// through EOF/cancellation. No route reads or mutates the cache filesystem.
import { fail, notFound } from '#opensubsonic/envelope.ts';
import { integerParam, requiredParam } from '#opensubsonic/params.ts';
import { hlsCore, hlsFailure, hlsOptions } from '#opensubsonic/hls.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  const params = context.state.params!;
  const id = requiredParam(context, 'id');
  if (id instanceof Response) return id;
  const song = await context.app.library.getSong(id);
  if (!song?.isVideo) return notFound(context);
  const segmentIndex = integerParam(params.get('segmentIndex'));
  if (segmentIndex === null || segmentIndex < 0) {
    return fail(context, 10, 'segmentIndex must be a non-negative integer');
  }
  const layout = params.get('layout') ?? undefined;
  if (
    layout !== undefined &&
    (!/^[a-f0-9]{12}$/.test(layout) || params.getAll('layout').length !== 1)
  ) {
    return fail(context, 10, 'Invalid HLS layout');
  }
  const option = hlsOptions(
    context,
    params.get('bitRate') ?? params.get('maxBitRate') ?? undefined,
  );
  if (option instanceof Response) return option;
  const root = context.app.cfg.dataDir;
  if (!root) return hlsFailure(context);
  const signal = context.app.media.hlsSegmentSignal(request._raw.signal);
  const view = await hlsCore(
    context,
    () =>
      context.app.library.openSong(
        song,
        (path) =>
          context.app.media.hls(path, `${root}/hls`, option, { signal }),
      ),
  );
  if (view instanceof Response) return view;
  if (!view) {
    request._raw.signal.throwIfAborted();
    return hlsFailure(context);
  }
  try {
    const stream = await view.segment(segmentIndex, signal, layout);
    return stream
      ? new Response(stream, { headers: { 'content-type': 'video/MP2T' } })
      : new Response(null, { status: 404 });
  } catch {
    request._raw.signal.throwIfAborted();
    return hlsFailure(context);
  } finally {
    await view.release();
  }
};
