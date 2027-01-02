// Core owns stream decisions and their execution. Hats parse wire arguments;
// one prepared decision governs GET/HEAD, legacy streaming and negotiation.
// Media delivery has no playback-state capability: apps report separately.
import { serveFile as serveKnownFile } from '@std/http/file-server';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { extname } from 'node:path';
import type { Media, Probe } from './media.ts';
import type { HlsDimensions } from './hls-cache.ts';
import type { FileSource } from './file-source.ts';
import type { Sessions } from './sessions.ts';
import { ownResponseBody } from './response-body.ts';
import {
  libraryFileBody,
  openLibraryFile,
  statLibraryFile,
} from './library-files.ts';
import { matchesIfRange, notModified, serveId3v23 } from './stream-id3v23.ts';
import { type Log, scopedLog } from './logging.ts';
import {
  type ClientCapabilities,
  type MediaIntent,
  negotiate,
  type Negotiation,
} from './stream-negotiation.ts';
import { openSong, type SongPlaces } from './song-file.ts';

export interface StreamFile {
  /** The song, whatever its file is called. Episodes and loose files have none. */
  id?: string;
  path: string;
  isVideo: boolean;
  release?(): Promise<void>;
}
export interface StreamOptions {
  timeOffset?: number;
  estimateContentLength?: boolean;
  videoSize?: HlsDimensions;
  converted?: boolean;
}
export interface FileStreamOptions {
  id3v23?: boolean;
}
export interface SessionStreamOptions extends StreamOptions, FileStreamOptions {
  format?: string;
  maxBitRateKbps?: number;
}
export type StreamDecision =
  | { kind: 'direct'; intent: MediaIntent }
  | {
    kind: 'transcode';
    format: string;
    bitRateKbps: number;
    sampleRate?: number;
    channels?: number;
  };
export class StreamError extends Error {
  constructor(
    public readonly code:
      | 'incompatible_media'
      | 'cannot_stream_media'
      | 'invalid_video_size',
    message: string,
  ) {
    super(message);
    this.name = 'StreamError';
  }
}
export interface StreamService {
  source: FileSource;
  acceptsVideoOptions(format?: string): boolean;
  file(
    request: Request,
    path: string | StreamFile,
    options?: FileStreamOptions,
  ): Promise<Response>;
  play(
    request: Request,
    file: StreamFile,
    format?: string,
    maxBitRateKbps?: number,
    options?: StreamOptions,
  ): Promise<Response | null>;
  decision(
    file: StreamFile,
    capabilities: ClientCapabilities,
    username: string,
    intent?: MediaIntent,
  ): Promise<(Negotiation & { transcodeParams: string }) | null>;
  session(
    request: Request,
    file: StreamFile,
    caller: string,
    sessionId: string,
    options?: SessionStreamOptions,
  ): Promise<Response>;
  negotiated(
    request: Request,
    file: StreamFile,
    token: string,
    username: string,
    offset?: number,
  ): Promise<Response>;
}

// Normalize unlimited once, before any target or bitrate selection.
const limit = (value?: number) =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : Infinity;
const offsetSeconds = (value?: number) =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : 0;

// Unavailable audio encoders also keep the legacy MP3 fallback.
const AUDIO_FORMATS = [
  'mp2',
  'mp3',
  'aac',
  'alac',
  'flac',
  'm4a',
  'ogg',
  'opus',
  'wav',
];

export function acceptsVideoOptions(format?: string): boolean {
  return format === undefined ||
    (format !== 'raw' && !AUDIO_FORMATS.includes(format));
}

function videoTranscodeRequested(
  format: string | undefined,
  container: string,
  over: boolean,
  options: StreamOptions,
) {
  return options.converted === true || options.videoSize !== undefined ||
    ((format === 'mp4' || format === container) &&
      (offsetSeconds(options.timeOffset) > 0 || over));
}

function validateVideoSize(
  { width, height }: HlsDimensions,
  probe: Probe,
  maxDimension: number,
) {
  if (
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width < 2 || height < 2 ||
    width > Math.min(maxDimension, probe.videoWidth ?? Infinity) ||
    height > Math.min(maxDimension, probe.videoHeight ?? Infinity)
  ) {
    throw new StreamError(
      'invalid_video_size',
      'size must fit the source and media.hls.maxDimension',
    );
  }
}

/** The bytes which std's file server takes this header for, the last included.
 * Null: it sends everything. */
export function requestedRange(
  value: string,
  size: number,
): { start: number; end: number } | null {
  const [, first, last] = /bytes=(\d+)?-(\d+)?$/u.exec(value) ?? [];
  if (first !== undefined) {
    return { start: +first, end: last === undefined ? size - 1 : +last };
  }
  return last === undefined ? null : { start: size - +last, end: size - 1 };
}

/** Answers as std's file server does, which would open and read the file on its
 * own. It still makes the headers, and every answer without a body. */
export async function serveFile(
  request: Request,
  path: string,
): Promise<Response> {
  const fileInfo = await statLibraryFile(path, { sound: true }).catch(
    (error) => {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    },
  );
  const known = (request: Request) =>
    serveKnownFile(request, path, { fileInfo });
  if (!fileInfo || fileInfo.isDirectory || request.method !== 'GET') {
    return await known(request);
  }
  const { headers } = await known(new Request(request.url, { method: 'HEAD' }));
  const { size } = fileInfo;
  const value = request.headers.get('range');
  const range = value && size ? requestedRange(value, size) : null;
  if (
    notModified(request, headers) ||
    range && (range.end < range.start || range.start >= size || range.end < 0)
  ) return await known(request);
  const file = await openLibraryFile(path, {
    signal: request.signal,
    sound: true,
  });
  if (!range) {
    return new Response(libraryFileBody(file), { statusText: 'OK', headers });
  }
  const start = Math.max(0, range.start), end = Math.min(range.end, size - 1);
  try {
    await file.seek(start, Deno.SeekMode.Start);
  } catch (error) {
    file.close();
    throw error;
  }
  headers.set('content-range', `bytes ${start}-${end}/${size}`);
  headers.set('content-length', String(end - start + 1));
  return new Response(libraryFileBody(file, end - start + 1), {
    status: 206,
    statusText: 'Partial Content',
    headers,
  });
}

export function createStream(
  media: Media,
  cfg?: { absentToMp3?: boolean; secret?: string },
  log: Log = scopedLog('stream'),
  source: FileSource = () => Promise.resolve(null),
  sessions?: Pick<Sessions, 'playbackCapabilities'>,
  /** Where a song is, for whoever did not find its file any more. */
  places?: SongPlaces,
): StreamService {
  const secret = cfg?.secret ?? crypto.randomUUID();
  const signature = (payload: string) =>
    createHmac('sha256', secret).update(payload).digest();
  /** What a negotiated stream is for. The stamp tells whether it still is. */
  const fileKey = ({ id, path }: StreamFile) =>
    createHash('sha256').update(id ?? path).digest('hex');
  const stamp = async (path: string) => {
    const stat = await statLibraryFile(path, { sound: true });
    return `${stat.size}:${stat.mtime?.getTime()}:${stat.ino}`;
  };
  async function originalFile(
    request: Request,
    path: string,
  ) {
    // std's file server owns ranges/validators but does not implement If-Range.
    // Enforce it here for every original-file consumer, before opening a body.
    const ifRange = request.headers.get('if-range');
    if (
      request.method === 'GET' && request.headers.has('range') &&
      ifRange !== null
    ) {
      const metadata = await serveFile(
        new Request(request, { method: 'HEAD' }),
        path,
      );
      if (!matchesIfRange(ifRange, metadata.headers)) {
        const headers = new Headers(request.headers);
        headers.delete('range');
        request = new Request(request, { headers });
      }
    }
    return serveFile(request, path);
  }
  async function fixed(
    request: Request,
    path: string,
    options: FileStreamOptions = {},
  ) {
    const converted = options.id3v23 ? await serveId3v23(request, path) : null;
    const response = converted ?? await originalFile(request, path);
    let probe: Awaited<ReturnType<Media['probe']>>;
    try {
      probe = await media.probe(path, { sound: true });
    } catch (error) {
      try {
        await response.body?.cancel(error);
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          'File probe and cleanup failed',
        );
      }
      throw error;
    }
    if (probe.durationMs !== null) {
      response.headers.set(
        'X-Content-Duration',
        String(probe.durationMs / 1000),
      );
    }
    return response;
  }
  const serve = async (
    request: Request,
    file: StreamFile,
    decision: StreamDecision,
    options: SessionStreamOptions = {},
  ): Promise<Response | null> => {
    if (decision.kind === 'direct') {
      // Enforce the prepared contract at execution too, including signed
      // decisions made before this contract existed (which lack an intent).
      if (!['audio', 'video'].includes(decision.intent)) return null;
      if (
        decision.intent === 'audio' &&
        (file.isVideo ||
          (await media.probe(file.path, { sound: true })).hasVideo)
      ) return null;
      return fixed(request, file.path, options);
    }
    const profile = (await media.audioProfiles()).find((p) =>
      p.format === decision.format
    );
    if (!profile) return null;
    const probe = await media.probe(file.path, { sound: true });
    if (!probe.hasAudio) return null;
    const offset = offsetSeconds(options.timeOffset);
    const headers = new Headers({
      'content-type': profile.contentType,
      'accept-ranges': 'none',
    });
    if (probe.durationMs !== null) {
      headers.set('X-Content-Duration', String(probe.durationMs / 1000));
    }
    const empty = probe.durationMs !== null &&
      offset * 1000 >= probe.durationMs;
    // Navidrome media_streamer.go:149-151,165-172: full source duration,
    // selected kbps and 1024 (not 1000), even for an offset request.
    if (options.estimateContentLength && probe.durationMs !== null) {
      headers.set(
        'content-length',
        String(
          Math.trunc(probe.durationMs / 1000 * decision.bitRateKbps / 8 * 1024),
        ),
      );
    }
    if (empty) {
      log.event('stream_empty', {
        path: file.path,
        format: decision.format,
        offset,
      });
      headers.set('content-length', '0');
    }
    if (request.method === 'HEAD' || empty) {
      return new Response(null, { headers });
    }
    const audio = await media.transcodeAudio(file.path, decision.format, {
      bitRateKbps: decision.bitRateKbps,
      startSeconds: offset,
      sampleRate: decision.sampleRate,
      channels: decision.channels,
      signal: request.signal,
    });
    if (!audio) return null;
    const body = ownResponseBody(
      audio.stream,
      () => audio.completion,
      request.signal,
    );
    return new Response(body.stream, { headers });
  };
  async function serveVideo(
    request: Request,
    file: StreamFile,
    probe: Probe,
    ceiling: number,
    options: StreamOptions,
  ): Promise<Response | null> {
    if (!probe.hasVideo) return null;
    const offset = offsetSeconds(options.timeOffset);
    const headers = new Headers({
      'content-type': 'video/mp4',
      'accept-ranges': 'none',
    });
    if (probe.durationMs !== null) {
      headers.set('X-Content-Duration', String(probe.durationMs / 1000));
      if (offset * 1000 >= probe.durationMs) {
        log.event('stream_empty', { path: file.path, format: 'mp4', offset });
        headers.set('content-length', '0');
        return new Response(null, { headers });
      }
    }
    if (request.method === 'HEAD') return new Response(null, { headers });
    const video = await media.transcodeVideo(file.path, {
      ...options.videoSize,
      maxBitRateKbps: ceiling,
      startSeconds: offset,
      signal: request.signal,
    });
    if (!video) return null;
    const body = ownResponseBody(
      video.stream,
      () => video.completion,
      request.signal,
    );
    return new Response(body.stream, { headers });
  }
  const prepare = async (
    file: StreamFile,
    capabilities: ClientCapabilities,
    intent: MediaIntent,
  ) => {
    const source = await media.describeAudio(file.path, { sound: true });
    if (!source) return null;
    const probe = await media.probe(file.path, { sound: true });
    return negotiate(source, capabilities, await media.audioProfiles(), {
      intent,
      hasVideo: file.isVideo || probe.hasVideo,
    });
  };
  async function releaseFailure(
    file: StreamFile,
    error: unknown,
  ): Promise<never> {
    try {
      await file.release?.();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Stream and generation release failed',
      );
    }
    throw error;
  }
  async function withFile<T extends Response | null>(
    request: Request,
    file: StreamFile,
    work: () => Promise<T>,
  ): Promise<T> {
    let response: T;
    try {
      response = await work();
    } catch (error) {
      return releaseFailure(file, error);
    }
    if (!response?.body || response.status >= 400) {
      await file.release?.();
      return response;
    }
    const body = ownResponseBody(
      response.body,
      () => file.release?.(),
      request.signal,
    );
    return new Response(body.stream, response) as T;
  }
  const isRefused = (result: unknown) =>
    result === null || result instanceof Response && result.status >= 400;
  /** A move can come between the catalog's answer and the opening of the file.
   * Then all of it is done once more where the song is now. */
  async function followed<T>(
    file: StreamFile,
    work: (file: StreamFile) => Promise<T>,
  ): Promise<T> {
    if (file.id === undefined) return await work(file);
    let refused: { result: T } | undefined;
    const dropRefused = async () => {
      const { result } = refused ?? {};
      if (result instanceof Response) await result.body?.cancel();
    };
    const opened = await openSong(
      places,
      { id: file.id, path: file.path },
      async (path) => {
        const result = await work({ ...file, path });
        await dropRefused();
        if (!isRefused(result)) return { result };
        refused = { result };
        return null;
      },
    );
    return (opened ?? refused!).result;
  }
  const service: StreamService = {
    source,
    acceptsVideoOptions,
    file(request, source, options) {
      const file = typeof source === 'string'
        ? { path: source, isVideo: false }
        : source;
      return withFile(
        request,
        file,
        () => followed(file, ({ path }) => fixed(request, path, options)),
      );
    },
    async play(request, file, format, maxBitRateKbps, options = {}) {
      if (format === 'raw') return fixed(request, file.path);
      const ceiling = limit(maxBitRateKbps);
      const probe = await media.probe(file.path, { sound: true });
      const over = probe.bitrateKbps !== null && probe.bitrateKbps > ceiling;
      const container = extname(file.path).slice(1).toLowerCase();
      if (file.isVideo && acceptsVideoOptions(format)) {
        if (options.videoSize) {
          validateVideoSize(
            options.videoSize,
            probe,
            await media.videoDimensionLimit(),
          );
        }
        if (videoTranscodeRequested(format, container, over, options)) {
          return serveVideo(request, file, probe, ceiling, options);
        }
        if (format === container && !over) return fixed(request, file.path);
      }
      let target = format;
      if (!file.isVideo && format === undefined && !cfg?.absentToMp3 && !over) {
        return fixed(request, file.path);
      }
      if (!file.isVideo && format === probe.audioCodec && !over) {
        return fixed(request, file.path);
      }
      if (target === undefined && over && !file.isVideo) {
        target = probe.audioCodec ?? undefined;
      }
      const profiles = await media.audioProfiles();
      const profile = profiles.find((p) => p.format === target) ??
        profiles.find((p) => p.format === 'mp3');
      if (!profile) return null;
      if (
        !file.isVideo && format !== undefined &&
        profile.format === probe.audioCodec && !over
      ) return fixed(request, file.path);
      return serve(
        request,
        file,
        {
          kind: 'transcode',
          format: profile.format,
          bitRateKbps: Math.min(profile.bitRateKbps, ceiling),
        },
        options,
      );
    },
    async decision(file, capabilities, username, intent = 'audio') {
      const result = await prepare(file, capabilities, intent);
      if (!result) return null;
      let token = '';
      if (result.selection) {
        const payload = Buffer.from(
          JSON.stringify({
            file: fileKey(file),
            stamp: await stamp(file.path),
            username,
            decision: result.selection,
          }),
        ).toString('base64url');
        token = `${payload}.${signature(payload).toString('base64url')}`;
      }
      return { ...result, transcodeParams: token };
    },
    async session(request, file, caller, sessionId, options = {}) {
      if (!sessions) throw new Error('Session streaming is not configured');
      // Resolve for every read: declaration replacement, revocation, live
      // encoder settings and source facts must not be cached in a token.
      const registered = await sessions.playbackCapabilities(
        caller,
        sessionId,
      );
      let capabilities: ClientCapabilities = registered ?? {
        name: 'Default audio',
        platform: 'http',
        transcodingProfiles: [{
          container: 'mp3',
          audioCodec: 'mp3',
          protocol: 'http',
        }],
      };
      // A format override is an explicit replacement of device preferences,
      // never the legacy selector's permissive fallback to another encoder.
      if (options.format !== undefined) {
        const profile = (await media.audioProfiles()).find((p) =>
          p.format === options.format
        );
        if (!profile) {
          throw new StreamError(
            'incompatible_media',
            'Requested encoder is unavailable',
          );
        }
        capabilities = {
          name: capabilities.name,
          platform: capabilities.platform,
          maxAudioBitrate: capabilities.maxAudioBitrate,
          maxTranscodingAudioBitrate: capabilities.maxTranscodingAudioBitrate,
          transcodingProfiles: [{
            container: profile.container,
            audioCodec: profile.codec,
            protocol: 'http',
          }],
        };
      }
      if (options.maxBitRateKbps !== undefined) {
        capabilities = {
          ...capabilities,
          maxAudioBitrate: options.maxBitRateKbps * 1000,
          maxTranscodingAudioBitrate: options.maxBitRateKbps * 1000,
        };
      }
      const result = await prepare(file, capabilities, 'audio');
      if (!result) {
        throw new StreamError(
          'cannot_stream_media',
          'Cannot inspect media stream',
        );
      }
      if (!result.selection) {
        throw new StreamError('incompatible_media', result.errorReason);
      }
      const response = await serve(request, file, result.selection, options);
      if (!response) {
        throw new StreamError(
          'cannot_stream_media',
          'Cannot create media stream',
        );
      }
      return response;
    },
    async negotiated(request, file, token, username, offset) {
      let decision: StreamDecision;
      try {
        const [payload, mac, extra] = token.split('.');
        const expected = signature(payload);
        const actual = Buffer.from(mac, 'base64url');
        if (
          extra !== undefined || actual.length !== expected.length ||
          !timingSafeEqual(actual, expected)
        ) throw new Error('Invalid token');
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
        if (
          claims.file !== fileKey(file) ||
          claims.username !== username ||
          claims.stamp !== await stamp(file.path) ||
          (claims.decision.kind === 'direct' &&
            !['audio', 'video'].includes(claims.decision.intent))
        ) throw new Error('Stale token');
        decision = claims.decision;
      } catch {
        return new Response('Invalid or stale transcodeParams', {
          status: 410,
        });
      }
      return await serve(request, file, decision, {
        timeOffset: offset,
      }) ?? new Response('Cannot create media stream', { status: 500 });
    },
  };
  // Only public boundaries own a generation. Internal prepare/serve/fixed
  // helpers borrow it and must not release it while their caller still works.
  return {
    ...service,
    play: (request, file, ...args) =>
      withFile(
        request,
        file,
        () => followed(file, (file) => service.play(request, file, ...args)),
      ),
    session: (request, file, ...args) =>
      withFile(
        request,
        file,
        () => followed(file, (file) => service.session(request, file, ...args)),
      ),
    negotiated: (request, file, ...args) =>
      withFile(
        request,
        file,
        () =>
          followed(file, (file) => service.negotiated(request, file, ...args)),
      ),
    async decision(file, ...args) {
      let result;
      try {
        result = await followed(
          file,
          (file) => service.decision(file, ...args),
        );
      } catch (error) {
        return releaseFailure(file, error);
      }
      await file.release?.();
      return result;
    },
  };
}
