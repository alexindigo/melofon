import { core, fail, invalidField } from './errors.ts';
import { queryFields } from './input.ts';
import type { HatContext, HatRequest, HlsOptions, HlsView } from './types.ts';
import { getVideo } from './video.ts';

const renditionFields = ['bitRateKbps', 'size', 'audioTrack'];

function integer(raw: string, minimum: number): number | undefined {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum) {
    return undefined;
  }
  return value;
}

function renditionInteger(raw: string, minimum: number, field: string): number {
  return integer(raw, minimum) ?? invalidField(field, `Invalid HLS ${field}`);
}

export function hlsOptions(request: HatRequest, master = true): HlsOptions[] {
  const params = queryFields(
    new URL(request._raw.url).searchParams,
    master ? renditionFields : [...renditionFields, 'layout'],
    master ? 'bitRateKbps' : undefined,
  );
  const track = params.get('audioTrack');
  const audioTrack = track === null
    ? undefined
    : renditionInteger(track, 0, 'audioTrack');
  const rungs = params.getAll('bitRateKbps');
  return (rungs.length ? rungs : [undefined]).map((raw) => {
    if (raw !== undefined && !/^\d+(?:@\d+x\d+)?$/.test(raw)) {
      invalidField('bitRateKbps', 'Invalid HLS rendition');
    }
    const [rate, embeddedSize] = raw?.split('@') ?? [];
    if (embeddedSize !== undefined && params.has('size')) {
      invalidField('size', 'Specify HLS dimensions only once');
    }
    const size = embeddedSize ?? params.get('size');
    let dimensions: Pick<HlsOptions, 'width' | 'height' | 'dimensionField'> =
      {};
    if (size != null) {
      const field = embeddedSize === undefined ? 'size' : 'bitRateKbps';
      if (!/^\d+x\d+$/.test(size)) {
        invalidField(field, 'Invalid HLS size');
      }
      const [width, height] = size.split('x').map((n) =>
        renditionInteger(n, 2, field)
      );
      if (width % 2 || height % 2) {
        invalidField(field, 'HLS dimensions must be even');
      }
      dimensions = {
        width,
        height,
        dimensionField: embeddedSize === undefined ? 'size' : 'bitRate',
      };
    }
    return {
      ...(rate === undefined
        ? {}
        : { kbps: renditionInteger(rate, 1, 'bitRateKbps') }),
      ...dimensions,
      ...(audioTrack === undefined ? {} : { audioTrack }),
    };
  });
}

/** Only media selection travels in links. Authentication stays in headers. */
export function hlsQuery(option: HlsOptions): string {
  const params = new URLSearchParams();
  if (option.kbps !== undefined) {
    params.set(
      'bitRateKbps',
      `${option.kbps}${
        option.width === undefined ? '' : `@${option.width}x${option.height}`
      }`,
    );
  } else if (option.width !== undefined) {
    params.set('size', `${option.width}x${option.height}`);
  }
  if (option.audioTrack !== undefined) {
    params.set('audioTrack', String(option.audioTrack));
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

export async function hlsVideo(
  context: HatContext,
  id: string,
  options: HlsOptions[],
) {
  const detail = await getVideo(context, id);
  if (
    options.some((option) =>
      option.audioTrack !== undefined &&
      !detail.details?.audio.some((track) => track.index === option.audioTrack)
    )
  ) {
    invalidField('audioTrack', 'Unknown video audio track');
  }
  return detail.song;
}

export async function withHls<T>(
  context: HatContext,
  song: { id: string; path: string },
  option: HlsOptions,
  consume: (view: HlsView) => T | Promise<T>,
  wait?: { signal?: AbortSignal },
): Promise<T> {
  const root = context.app.cfg.dataDir;
  if (!root) fail(500, 'internal_error', 'Unable to prepare HLS video');
  const view = await core(() =>
    context.app.library.openSong(
      song,
      (path) => context.app.media.hls(path, `${root}/hls`, option, wait),
    )
  );
  if (!view) fail(500, 'internal_error', 'Unable to prepare HLS video');
  try {
    return await consume(view);
  } finally {
    await view.release();
  }
}

export async function hlsPlaylist(request: HatRequest, context: HatContext) {
  const options = hlsOptions(request);
  const song = await hlsVideo(context, request.params.id, options);
  const root = context.app.cfg.dataDir;
  if (!root) fail(500, 'internal_error', 'Unable to prepare HLS video');
  const views = await core(() =>
    context.app.library.openSong(
      song,
      (path) => context.app.media.hlsRenditions(path, `${root}/hls`, options),
    )
  );
  if (!views) fail(500, 'internal_error', 'Unable to prepare HLS video');
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  try {
    for (const [index, option] of options.entries()) {
      const view = views[index];
      const query = hlsQuery(option);
      if (options.length > 1) {
        lines.push(
          `#EXT-X-STREAM-INF:BANDWIDTH=${view.bandwidth},RESOLUTION=${view.width}x${view.height}`,
          `hls.m3u8${query}`,
        );
      } else {
        lines.push(
          `#EXT-X-TARGETDURATION:${view.targetDuration}`,
          '#EXT-X-MEDIA-SEQUENCE:0',
          '#EXT-X-PLAYLIST-TYPE:VOD',
        );
        const segmentQuery = `${
          query ? `${query}&` : '?'
        }layout=${view.layoutId}`;
        for (const [index, segment] of view.segments.entries()) {
          lines.push(
            `#EXTINF:${segment.duration},`,
            `hls/segments/${index}.ts${segmentQuery}`,
          );
        }
        lines.push('#EXT-X-ENDLIST');
      }
    }
  } finally {
    for (const view of views) await view.release();
  }
  return new Response(lines.join('\n') + '\n', {
    headers: {
      'content-type': 'application/vnd.apple.mpegurl',
      'cache-control': 'no-store',
    },
  });
}

export async function hlsSegment(request: HatRequest, context: HatContext) {
  const index = integer(request.params.index, 0);
  if (index === undefined) fail(404, 'not_found', 'HLS segment not found');
  const options = hlsOptions(request, false);
  const layout = request.query.get('layout') ?? undefined;
  if (layout !== undefined && !/^[a-f0-9]{12}$/.test(layout)) {
    invalidField('layout', 'Invalid HLS layout');
  }
  const song = await hlsVideo(context, request.params.id, options);
  const signal = context.app.media.hlsSegmentSignal(request._raw.signal);
  try {
    return await withHls(context, song, options[0], async (view) => {
      const body = await view.segment(index, signal, layout).catch(() => {
        fail(500, 'internal_error', 'Unable to prepare HLS segment');
      });
      if (!body) fail(404, 'not_found', 'HLS segment not found');
      return new Response(body, {
        headers: { 'content-type': 'video/MP2T', 'cache-control': 'no-store' },
      });
    }, { signal });
  } catch (error) {
    request._raw.signal.throwIfAborted();
    throw error;
  }
}
