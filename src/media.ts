// src/media.ts — app.media: in-process media probing via node-av (N-API
// bindings to FFmpeg's libraries — never the ffmpeg/ffprobe CLI, never Deno
// FFI to libav; see ~/Documents/melofon/todos/ffmpeg-deno-ffi.md for the
// long-term binding TODO). Hats and scan see only this interface; nothing
// else in the tree imports node-av. HLS prepares H.264/AAC event/VOD outputs
// through a core-owned bounded cache, remuxing compatible sources or encoding
// requested renditions. M6 adds decodePcm for the boots: the engine's current
// track decoded to raw interleaved PCM (44100/16-bit/stereo, the RAOP default quality in
// raop.c), streamed frame by frame. The transcode slice adds transcodeAudio:
// decode → encode → mux, STREAMED through the muxer's write callback into a
// ReadableStream (chunked HTTP, never buffered whole, no ffmpeg CLI).
import { PCM_RATE, pcmOrigin } from './pcm-origin.ts';
import {
  AV_CHANNEL_LAYOUT_STEREO,
  AV_CODEC_FLAG_QSCALE,
  AV_CODEC_ID_AAC,
  AV_CODEC_ID_ALAC,
  AV_CODEC_ID_FLAC,
  AV_CODEC_ID_H264,
  AV_CODEC_ID_MP1,
  AV_CODEC_ID_MP2,
  AV_CODEC_ID_MP3,
  AV_CODEC_ID_OPUS,
  AV_CODEC_ID_VORBIS,
  AV_DISPOSITION_ATTACHED_PIC,
  AV_NOPTS_VALUE,
  AV_PICTURE_TYPE_I,
  AV_PIX_FMT_RGBA,
  AV_PIX_FMT_YUV420P,
  AV_PIX_FMT_YUVJ420P,
  AV_SAMPLE_FMT_S16,
  AV_TIME_BASE,
  AV_TIME_BASE_Q,
  AVDISCARD_ALL,
  AVERROR_EIO,
  avGetCodecName,
  avImageGetBufferSize,
  AVMEDIA_TYPE_AUDIO,
  AVMEDIA_TYPE_SUBTITLE,
  AVMEDIA_TYPE_VIDEO,
  type AVPixelFormat,
  avRescaleQ,
  AVSEEK_CUR,
  AVSEEK_END,
  AVSEEK_FLAG_BACKWARD,
  AVSEEK_SET,
  AVSEEK_SIZE,
  Codec,
  Decoder,
  type DecoderOptions,
  Demuxer,
  Encoder,
  FF_ENCODER_AAC,
  FF_ENCODER_LIBMP3LAME,
  FF_ENCODER_LIBOPUS,
  FF_ENCODER_LIBVORBIS,
  FF_ENCODER_LIBWEBP_ANIM,
  FF_ENCODER_LIBX264,
  FF_ENCODER_MJPEG,
  FF_ENCODER_PNG,
  FF_QP2LAMBDA,
  FFmpegError,
  FilterAPI,
  type FilterOptions,
  Frame,
  Log as FFmpegLog,
  Muxer,
  pipeline,
  Rational,
  SoftwareScaleContext,
  type Stream as AvStream,
  SWS_BICUBIC,
} from 'node-av';
import { Buffer } from 'node:buffer';
import { extname } from 'node:path';
import { createHash } from 'node:crypto';
import { type Log, scopedLog } from './logging.ts';
import { acquireHeartbeat } from './heartbeat.ts';
import { holdDiagnostics, publicDiagnostic } from './private-diagnostics.ts';
import {
  createReleaseSet,
  releaseOrThrow,
  type ReleaseSet,
} from './releases.ts';
import type { State } from './state.ts';
import {
  closeLibraryInput,
  endAtLibraryStop,
  inLibraryLanes,
  libraryCall,
  type LibraryFile,
  type LibraryFiles,
} from './library-files.ts';
import {
  createHlsCache,
  fitVideoDimensions,
  HLS_MAX_DIMENSION,
  type HlsDimensions,
  hlsDimensions,
  type HlsEncodingSettings,
  type HlsOptions,
  type HlsPublisher,
  hlsSegmentSignal,
  type HlsSourceFacts,
  type HlsTimingFacts,
  type HlsView,
} from './hls-cache.ts';
import {
  estimateBandwidth,
  planFixedSegments,
  planRemuxSegments,
} from './hls-plan.ts';
import {
  type CaptionCue,
  type MediaTrack,
  renderCaptions,
  TEXT_SUBTITLES,
} from './video.ts';

/** `sound`: somebody listens or watches, as opposed to one who only looks at the
 * file. The audio library reads on a thread of its own for each open input,
 * `av-reader`, which is none of the 32: 40 streams whose reads hang leave the
 * database all of them. But it waits for that thread on one of the 32 when it
 * closes, and seeks there. So both need places, too. */
function openMedia(
  path: string,
  sound: boolean,
  options?: Parameters<typeof Demuxer.open>[1],
  files?: LibraryFiles,
): Promise<Demuxer> {
  const call = { signal: options?.signal, sound };
  const run = files?.call ?? libraryCall;
  return run(path, async () => {
    const input = await Demuxer.open(path, options);
    inLibraryLanes(input.getFormatContext(), path, ['seekFrame'], call, run);
    const close = input.close.bind(input);
    input.close = () => closeLibraryInput(path, close, { sound });
    return input;
  }, call);
}

const ffmpegLevel = FFmpegLog.getLevel();
const ffmpegMarkers = new Map<string, () => void>();
FFmpegLog.setCallback(
  (sourceLevel, payload) => {
    const reached = ffmpegMarkers.get(payload.trim());
    if (reached) return reached();
    scopedLog('media-native').event('dependency_ffmpeg', {
      sourceLevel,
      payload: publicDiagnostic(payload),
    });
  },
  { maxLevel: ffmpegLevel },
);

/** Read a private song without its tag names reaching the log. FFmpeg's
 * messages arrive later but in order, so its own marker ends the hold. */
export async function withPrivateDiagnostics<T>(
  work: () => Promise<T>,
): Promise<T> {
  const release = holdDiagnostics();
  try {
    return await work();
  } finally {
    const marker = `private-diagnostics-${crypto.randomUUID()}`;
    ffmpegMarkers.set(marker, () => {
      ffmpegMarkers.delete(marker);
      release();
    });
    FFmpegLog.log(ffmpegLevel, marker);
  }
}

/** The audio codec as a format token ('mp3', 'aac', 'ogg', …) when known. */
export type AudioCodecToken = string;

/** Playable video excludes embedded artwork. Keep the first genuine video
 * stream preference; image decoding deliberately uses the broader selector. */
export function movingVideoStream<
  T extends { codecpar: { codecType: number }; disposition: number },
>(streams: readonly T[]): T | undefined {
  return streams.find((stream) =>
    stream.codecpar.codecType === AVMEDIA_TYPE_VIDEO &&
    (stream.disposition & AV_DISPOSITION_ATTACHED_PIC) === 0
  );
}

export interface Probe {
  audioStreams?: MediaTrack[];
  subtitleStreams?: MediaTrack[];
  videoWidth?: number;
  videoHeight?: number;
  durationMs: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Container bitrate in kbps (0/unknown → null) — the maxBitRate ceiling. */
  bitrateKbps: number | null;
  /** The audio stream's codec as a format token, null when unknown/absent. */
  audioCodec: AudioCodecToken | null;
}

interface TranscodedMedia {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  /** Settles only after all native resources have been released. */
  completion: Promise<void>;
}

export type TranscodedAudio = TranscodedMedia;

interface VideoTranscodeOptions {
  width?: number;
  height?: number;
  maxBitRateKbps?: number;
  startSeconds?: number;
  signal?: AbortSignal;
}

export function videoStreamDimensions(
  source: HlsDimensions,
  requested: Partial<HlsDimensions>,
  maxDimension: number,
): HlsDimensions | null {
  const box = {
    width: Math.min(requested.width ?? maxDimension, maxDimension),
    height: Math.min(requested.height ?? maxDimension, maxDimension),
  };
  if (
    ![source.width, source.height, box.width, box.height].every((dimension) =>
      Number.isSafeInteger(dimension) && dimension >= 2
    )
  ) return null;
  return fitVideoDimensions(source, box);
}

export interface AudioDetails {
  protocol: string;
  container: string;
  codec: string;
  audioChannels?: number;
  audioBitrate?: number;
  audioProfile?: string;
  audioSamplerate?: number;
  audioBitdepth?: number;
}

export interface AudioProfile {
  format: string;
  container: string;
  codec: string;
  contentType: string;
  bitRateKbps: number;
  sampleRates: number[] | null;
  channelCounts: number[] | null;
}

export interface ExtractedAudio {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
}

/** Core owns the bytes (including any ICY removal), never a URL for FFmpeg.
 * Ownership transfers on call, including failed or cancelled acquisition. */
export interface CompressedInput {
  body: ReadableStream<Uint8Array>;
  close(): Promise<void>;
}

export interface InputPcm extends AsyncIterableIterator<Uint8Array> {
  return(): Promise<IteratorResult<Uint8Array>>;
  /** First requested sample in the normalized 44100 Hz output, relative to the
   * media start, not container PTS. Every yielded byte starts at this exact
   * frame (or the iterator is empty when the request is beyond EOF). */
  readonly originFrame: bigint;
  /** Natural decoder EOF only. Cancellation/cleanup is never evidence of EOF,
   * and neither fact means that an output sink has played the samples. */
  readonly eof: boolean;
  /** Notifies on natural EOF, before the final read joins decoder disposal. */
  readonly eofReached?: AbortSignal;
  /** Available container/stream duration, including native size/bitrate facts. */
  durationMs: number | null;
  /** Settles after reader/source/native cleanup attempts finish. Cleanup errors
   * still reject next()/return(); this receipt is neither EOF nor sink completion. */
  completion: Promise<void>;
}

export interface PcmOptions {
  signal?: AbortSignal;
  /** Rounded once to the nearest normalized output frame. */
  startMs?: number;
  /** Exact frame reopen, without a frames -> milliseconds -> frames round trip.
   * Mutually exclusive with startMs. */
  startFrame?: bigint;
}

/** Whether somebody waits to hear or see the file. Without it, nobody does. */
export type MediaUse = { sound: boolean };

export interface Media {
  /** Stop HLS intake and cancel/join its background encoding and cleanup. */
  close(): Promise<void>;
  /** afp/1: compressed audio packets only, excluding tags and container data.
   * Throws on I/O/demux failure. No audio or packets yields a null fingerprint.
   * pcmMd5 is FLAC's nonzero STREAMINFO checksum, never a decoded-audio hash. */
  fingerprint(file: string | LibraryFile): Promise<AudioFingerprint>;
  /** Never throws: unreadable/unsupported media probes as all-null/false. */
  probe(path: string, use?: MediaUse): Promise<Probe>;
  /** Inspect a retained prefix with a known logical response size. Seeking is
   * confined to the prefix; no native file/network subopens are permitted. */
  probeInputDuration(
    bytes: Uint8Array,
    size: number,
    signal: AbortSignal,
  ): Promise<number | null>;
  /** Extract supported text subtitle packets, preserving their stream timing. */
  captions(
    path: string,
    index: number,
    format: 'srt' | 'vtt',
  ): Promise<string | null>;
  /** Actual selected audio stream facts, separate from the legacy probe shape. */
  describeAudio(
    path: string,
    use?: MediaUse,
  ): Promise<AudioDetails | null>;
  /** Only installed, usable encoders; shared by negotiation and execution. */
  audioProfiles(): Promise<AudioProfile[]>;
  /** Audio track of `path` re-encoded to `format`, STREAMED: the muxer write
   * callback feeds a ReadableStream (client-paced via desiredSize
   * backpressure; client disconnect aborts the pipeline). Null when the
   * format has no profile, the file has no audio stream, or the encoder
   * cannot be created — pre-flight happens before any byte leaves, so the
   * hat's error envelope stays reachable. `bitRateKbps` clamps the profile's
   * default (maxBitRate). */
  transcodeAudio(
    path: string,
    format: string,
    opts?: {
      bitRateKbps?: number;
      startSeconds?: number;
      sampleRate?: number;
      channels?: number;
      signal?: AbortSignal;
    },
  ): Promise<TranscodedAudio | null>;
  /** Client-paced H.264/AAC in a non-seekable fragmented MP4. */
  transcodeVideo(
    path: string,
    options?: VideoTranscodeOptions,
  ): Promise<TranscodedMedia | null>;
  videoDimensionLimit(): Promise<number>;
  /** Shared VOD output. The signal bounds only this caller's acquisition. */
  hls(
    path: string,
    cacheRoot: string,
    options?: HlsOptions,
    wait?: { signal?: AbortSignal },
  ): Promise<HlsView | null>;
  hlsSegmentSignal(requestSignal: AbortSignal): AbortSignal;
  /** Admit the complete ladder before starting any output. Invalid options
   * throw HlsError; unreadable/unsupported sources still return null. */
  hlsRenditions(
    path: string,
    cacheRoot: string,
    options: HlsOptions[],
  ): Promise<HlsView[] | null>;
  /** Audio track of `path` decoded to raw interleaved PCM — 44100 Hz,
   * 16-bit, stereo, the RAOP default quality (raop.c). Boots stream the
   * chunks to their sink; each chunk is one decoded frame's bytes (a copy,
   * safe after the frame is freed). Reopen trims backward-seek overlap to the
   * exact requested normalized frame. When timestamps cannot establish that
   * origin, decode-and-skip from the start instead. Null when the file has no audio, seeking fails, or
   * the decoder cannot be created; mid-stream errors propagate. Breaking
   * out of the iteration cancels the decode and frees everything. Returning
   * its iterator also releases an acquired stream before its first next(). */
  decodePcm(
    path: string,
    opts?: PcmOptions,
  ): Promise<InputPcm | null>;
  /** Non-seekable core-fed audio. MIME is not evidence of format. Throws on
   * unsupported input, source failure or abort, preserving source errors. */
  decodeInputPcm(
    source: CompressedInput,
    opts?: PcmOptions,
  ): Promise<InputPcm>;
}

export interface AudioFingerprint {
  fingerprint: string | null;
  pcmMd5: string | null;
}

// MPEG packets can include trailing tags or leading padding. Only the first
// complete MPEG frame belongs to afp/1, never the whole packet's tail.
function mpegFrame(data: Uint8Array, first: boolean): Uint8Array | null {
  const rates = [44100, 48000, 32000];
  const v1 = [
    [32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    [32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  ];
  const v2 = [
    [32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  ];
  for (let at = 0; at + 4 <= data.length; at++) {
    if (data[at] !== 0xff || (data[at + 1] & 0xe0) !== 0xe0) continue;
    const version = (data[at + 1] >> 3) & 3;
    const layerBits = (data[at + 1] >> 1) & 3;
    const bitrateIndex = data[at + 2] >> 4;
    const rateIndex = (data[at + 2] >> 2) & 3;
    if (
      version === 1 || layerBits === 0 || bitrateIndex === 0 ||
      bitrateIndex === 15 || rateIndex === 3
    ) continue;
    const layer = 4 - layerBits;
    const bitrate = (version === 3 ? v1[layer - 1] : v2[layer === 1 ? 0 : 1])[
      bitrateIndex - 1
    ] * 1000;
    const sampleRate = rates[rateIndex] /
      (version === 3 ? 1 : version === 2 ? 2 : 4);
    const padding = (data[at + 2] >> 1) & 1;
    const length = layer === 1
      ? (Math.floor(12 * bitrate / sampleRate) + padding) * 4
      : Math.floor(
        (layer === 3 && version !== 3 ? 72 : 144) * bitrate / sampleRate,
      ) + padding;
    if (at + length > data.length) continue;
    const frame = data.subarray(at, at + length);
    if (first) {
      const mono = (frame[3] >> 6) === 3;
      const crc = (frame[1] & 1) === 0 ? 2 : 0;
      const sideInfo = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
      const marker = (offset: number) =>
        String.fromCharCode(...frame.subarray(offset, offset + 4));
      const xing = marker(4 + crc + sideInfo);
      if (xing === 'Xing' || xing === 'Info' || marker(36) === 'VBRI') {
        return null;
      }
    }
    return frame;
  }
  return null;
}

// Transcode profiles: format → encoder + muxer + wire content type + default
// bitrate. The muxer names are FFmpeg's own ('adts' = raw AAC frames).
// Unsupported requested targets are resolved by the stream service to mp3.
const TRANSCODE_PROFILES: Record<
  string,
  {
    encoder:
      | typeof FF_ENCODER_LIBMP3LAME
      | typeof FF_ENCODER_AAC
      | typeof FF_ENCODER_LIBOPUS
      | typeof FF_ENCODER_LIBVORBIS;
    muxer: string;
    contentType: string;
    bitRateKbps: number;
    frameSamples?: number;
  }
> = {
  mp3: {
    encoder: FF_ENCODER_LIBMP3LAME,
    muxer: 'mp3',
    contentType: 'audio/mpeg',
    bitRateKbps: 192,
  },
  aac: {
    encoder: FF_ENCODER_AAC,
    muxer: 'adts',
    contentType: 'audio/aac',
    bitRateKbps: 160,
  },
  opus: {
    encoder: FF_ENCODER_LIBOPUS,
    muxer: 'ogg',
    contentType: 'audio/ogg',
    bitRateKbps: 128,
  },
  ogg: {
    encoder: FF_ENCODER_LIBVORBIS,
    muxer: 'ogg',
    contentType: 'audio/ogg',
    bitRateKbps: 192,
    // libvorbis' native frame_size is 64. node-av's FIFO drains only one
    // frame per receive() until a packet exists; feeding decoder-sized
    // chunks overfills that FIFO and its EOF send loop drops EAGAIN frames.
    // Enforce the codec's input framing before the encoder owns the frames.
    frameSamples: 64,
  },
};

// Demuxer codec id → the format token the stream decision compares against.
function audioCodecToken(codecId: number): string | null {
  switch (codecId) {
    case AV_CODEC_ID_MP3:
      return 'mp3';
    case AV_CODEC_ID_AAC:
      return 'aac';
    case AV_CODEC_ID_OPUS:
      return 'opus';
    case AV_CODEC_ID_VORBIS:
      return 'ogg';
    case AV_CODEC_ID_FLAC:
      return 'flac';
    case AV_CODEC_ID_ALAC:
      return 'alac';
    default:
      return null;
  }
}

/** Without a number FFmpeg takes one thread per processor core, up to 16, for
 * every open song or cover. Where threads are limited, the next song then
 * cannot start one. Sound and single pictures are fast enough with one. */
const DECODER_THREADS = {
  audio: 1,
  picture: 1,
  /** One per core, up to 16: a film must be decoded faster than it plays. */
  video: 0,
};

/** The only way to a decoder here, so that none takes threads by omission. */
function createDecoder(
  stream: AvStream,
  kind: keyof typeof DECODER_THREADS,
  options: Pick<DecoderOptions, 'resample' | 'signal'> = {},
): Promise<Decoder> {
  return Decoder.create(stream, {
    ...options,
    context: { threadCount: DECODER_THREADS[kind] },
  });
}

/** Sound needs one; scaling a picture is split between two. */
const FILTER_THREADS = { audio: 1, video: 2 };

/** The only way to a filter graph here, for the same reason. node-av calls
 * `threads` deprecated, but its successor `graph.nbThreads` has no effect: it
 * is set after the graph has started one thread per processor core. */
function createFilter(
  description: string,
  kind: keyof typeof FILTER_THREADS,
  options: Pick<FilterOptions, 'signal'> = {},
): FilterAPI {
  return FilterAPI.create(description, {
    ...options,
    threads: FILTER_THREADS[kind],
  });
}

const EMPTY: Probe = {
  durationMs: null,
  hasVideo: false,
  hasAudio: false,
  bitrateKbps: null,
  audioCodec: null,
};

// The PCM contract every boot decodes to (RAOP's default quality).
const PCM_CHANNELS = 2;
const PCM_BYTES_PER_SAMPLE = 2 * PCM_CHANNELS; // s16le interleaved

// Only direct containers: no playlist/demuxer may open secondary resources.
const INPUT_FORMATS = ['mp3', 'aac', 'wav', 'flac', 'ogg', 'mov'];
const INPUT_LIMITS = {
  probeBytes: 65536,
  openBytes: 1048576,
  openTimeoutMs: 10000,
  bufferBytes: 1048576,
};

function coreInputOptions(probeBytes: number) {
  return {
    protocol_whitelist: 'NONE',
    format_whitelist: INPUT_FORMATS.join(','),
    enable_drefs: 0,
    use_absolute_path: 0,
    probesize: probeBytes,
    analyzeduration: 0,
  };
}

function inputDuration(input: Demuxer): number | null {
  const audio = input.audio();
  const seconds = input.duration > 0
    ? input.duration
    : audio && audio.duration !== AV_NOPTS_VALUE && audio.duration > 0n
    ? Number(audio.duration) * audio.timeBase.num / audio.timeBase.den
    : 0;
  return Number.isFinite(seconds) && seconds > 0
    ? Math.round(seconds * 1000)
    : null;
}

async function progressiveVideoStart(
  input: Demuxer,
  video: AvStream,
  start: number,
): Promise<bigint> {
  const origin = input.getFormatContext().startTime;
  const target = (origin === AV_NOPTS_VALUE ? 0n : origin) +
    BigInt(start) * BigInt(AV_TIME_BASE);
  if (start > 0) {
    FFmpegError.throwIfError(
      await input.getFormatContext().seekFrame(
        video.index,
        avRescaleQ(target, AV_TIME_BASE_Q, video.timeBase),
        AVSEEK_FLAG_BACKWARD,
      ),
      'Progressive video seek',
    );
  }
  return target;
}

/** A backward seek supplies decoding preroll. Trim it before either encoder,
 * then rebase both tracks to the same origin so they stay synchronized. */
function progressiveVideoFilters(
  dimensions: HlsDimensions,
  target: bigint,
  seek: boolean,
) {
  const seconds = Number(target) / AV_TIME_BASE;
  const points = `PTS-(${seconds}/TB)`;
  return {
    video: [
      ...(seek ? [`trim=start=${seconds}`] : []),
      ...(target !== 0n ? [`setpts=${points}`] : []),
      `scale=${dimensions.width}:${dimensions.height}`,
      'format=yuv420p',
    ].join(','),
    audio: [
      ...(seek ? [`atrim=start=${seconds}`] : []),
      target !== 0n ? `asetpts=${points}` : 'anull',
    ].join(','),
  };
}

interface ProgressiveInputTrack {
  decoder: Decoder;
  filter: FilterAPI;
}

interface ProgressiveFrame {
  index: number;
  frame: Frame;
}

async function* progressiveFrames(
  packets: ReturnType<Demuxer['packets']>,
  tracks: ReadonlyMap<number, ProgressiveInputTrack>,
  signal: AbortSignal,
): AsyncGenerator<ProgressiveFrame, void> {
  async function* filter(
    index: number,
    track: ProgressiveInputTrack,
    frame: Frame | null,
  ) {
    signal.throwIfAborted();
    const frames = await track.filter.processAll(frame);
    try {
      for (const item of frames) yield { index, frame: item };
    } finally {
      for (const item of frames) item.free();
    }
  }
  async function* decode(
    index: number,
    track: ProgressiveInputTrack,
    packet: Parameters<Decoder['decodeAll']>[0],
  ) {
    signal.throwIfAborted();
    const frames = await track.decoder.decodeAll(packet);
    try {
      for (const frame of frames) yield* filter(index, track, frame);
    } finally {
      for (const frame of frames) frame.free();
    }
  }
  for await (const packet of packets) {
    if (!packet) continue;
    try {
      const track = tracks.get(packet.streamIndex);
      if (track) yield* decode(packet.streamIndex, track, packet);
    } finally {
      packet.free();
    }
  }
  for (const [index, track] of tracks) {
    yield* decode(index, track, null);
    yield* filter(index, track, null);
  }
}

const PROGRESSIVE_STAGE_FRAMES = 16;
const PROGRESSIVE_STAGE_BYTES = 32 * 1024 * 1024;

async function stageProgressiveFrames(
  frames: ReturnType<typeof progressiveFrames>,
  audioIndex: number,
  staged: ProgressiveFrame[],
  lookAhead: () => Promise<boolean>,
): Promise<{ withAudio: boolean; pending?: ProgressiveFrame }> {
  let bytes = 0;
  for (
    let next = await frames.next();
    !next.done;
    next = await frames.next()
  ) {
    const { index, frame } = next.value;
    if (index === audioIndex) return { withAudio: true, pending: next.value };
    const size = avImageGetBufferSize(
      AV_PIX_FMT_YUV420P,
      frame.width,
      frame.height,
      64,
    );
    if (
      staged.length >= PROGRESSIVE_STAGE_FRAMES ||
      bytes + size > PROGRESSIVE_STAGE_BYTES
    ) {
      // Keep the main demuxer suspended at this frame. Looking at audio alone
      // avoids either unbounded video buffering or dropping a late audio track.
      return { withAudio: await lookAhead(), pending: next.value };
    }
    const copy = frame.clone();
    if (!copy) throw new Error('Could not retain progressive video frame');
    staged.push({ index, frame: copy });
    bytes += size;
  }
  return { withAudio: false };
}

async function progressiveAudioSurvives(
  path: string,
  start: number,
  filterExpression: string,
  signal: AbortSignal,
): Promise<boolean> {
  await using input = await openMedia(path, true, { signal });
  const video = movingVideoStream(input.streams);
  const audio = input.audio();
  if (!video || !audio) return false;
  await progressiveVideoStart(input, video, start);
  using decoder = await createDecoder(audio, 'audio', { signal });
  using filter = createFilter(filterExpression, 'audio', { signal });
  const tracks = new Map([[audio.index, { decoder, filter }]]);
  // A single surviving frame is sufficient; iterator return frees it and
  // stops reading. If none survives, progressiveFrames drains both stages.
  const frames = progressiveFrames(input.packets(audio.index), tracks, signal);
  try {
    const first = await frames.next();
    signal.throwIfAborted();
    return !first.done;
  } finally {
    await frames.return(undefined);
  }
}

interface ProgressiveOutputTrack {
  encoder: Encoder;
  index: number;
}

async function muxProgressiveFrames(
  output: Muxer,
  tracks: ReadonlyMap<number, ProgressiveOutputTrack>,
  frames: ReturnType<typeof progressiveFrames>,
  staged: ProgressiveFrame[],
  pending: ProgressiveFrame | undefined,
  signal: AbortSignal,
) {
  async function encode(track: ProgressiveOutputTrack, frame: Frame | null) {
    signal.throwIfAborted();
    const packets = await track.encoder.encodeAll(frame);
    try {
      for (const packet of packets) {
        await output.writePacket(packet, track.index);
      }
    } finally {
      for (const packet of packets) packet.free();
    }
  }
  async function write({ index, frame }: ProgressiveFrame) {
    const track = tracks.get(index);
    if (track) await encode(track, frame);
  }
  try {
    for (const frame of staged) await write(frame);
  } finally {
    for (const { frame } of staged) frame.free();
    staged.length = 0;
  }
  if (pending) await write(pending);
  for await (const frame of frames) await write(frame);
  for (const track of tracks.values()) await encode(track, null);
}

function pcmDecoder(input: Demuxer, signal?: AbortSignal): Promise<Decoder> {
  const audio = input.audio();
  if (!audio) throw new Error('Media input has no audio');
  return createDecoder(audio, 'audio', {
    signal,
    resample: {
      sampleRate: PCM_RATE,
      sampleFormat: AV_SAMPLE_FMT_S16,
      channelLayout: AV_CHANNEL_LAYOUT_STEREO,
    },
  });
}

/** A timestamp must resolve to an actual output-frame boundary, not a rounded
 * invented origin. Rate-converted decoders also need their original phase, so
 * they always use decode-and-skip, never this timestamp shortcut. */
function pcmTimestamp(pts: bigint, timeBase: { num: number; den: number }) {
  if (pts === AV_NOPTS_VALUE || timeBase.num <= 0 || timeBase.den <= 0) {
    return null;
  }
  const numerator = pts * BigInt(timeBase.num) * BigInt(PCM_RATE);
  const denominator = BigInt(timeBase.den);
  return numerator % denominator === 0n ? numerator / denominator : null;
}

/** How far before its place a FLAC start is tried again. */
const FLAC_SEEK_LEAD = 5n * BigInt(AV_TIME_BASE);

/** FFmpeg gives wrong times to a FLAC in Ogg after a seek to its last page. A
 * page has at most 255 packets, 27 s with usual blocks, and that many only in
 * silence. From well before that page the times are right. */
const OGG_FLAC_END_MS = 60000;

/** The latest place from which a FLAC in Ogg has right times. */
function beforeOggFlacEnd(input: Demuxer, audio: AvStream, start: bigint) {
  const ms = Math.max(0, (inputDuration(input) ?? 0) - OGG_FLAC_END_MS);
  return start + avRescaleQ(
    BigInt(ms),
    { num: 1, den: 1000 },
    audio.timeBase,
  );
}

/** Seek to a stream timestamp or, where that fails for FLAC, before it: the
 * caller skips up to its exact place. FFmpeg guesses a file position for a FLAC
 * timestamp and gives up when the guess lands behind the last packet header it
 * can read, so healthy files fail near their end. The start always works. */
async function seekAudio(
  input: Demuxer,
  audio: AvStream,
  target: bigint,
  operation: string,
) {
  const start = audio.startTime === AV_NOPTS_VALUE ? 0n : audio.startTime;
  if (
    audio.codecpar.codecId === AV_CODEC_ID_FLAC && input.formatName === 'ogg'
  ) {
    const latest = beforeOggFlacEnd(input, audio, start);
    if (latest < target) target = latest;
  }
  const targets = [target];
  if (audio.codecpar.codecId === AV_CODEC_ID_FLAC) {
    const before = target -
      avRescaleQ(FLAC_SEEK_LEAD, AV_TIME_BASE_Q, audio.timeBase);
    if (before > start) targets.push(before);
    targets.push(start);
  }
  let result = 0;
  for (const timestamp of targets) {
    result = await input.getFormatContext().seekFrame(
      audio.index,
      timestamp,
      AVSEEK_FLAG_BACKWARD,
    );
    if (result >= 0) return;
  }
  FFmpegError.throwIfError(result, operation);
}

/** Acquisition ownership is outside the generator, including return-before-next.
 * Stop pending IO first, but queue native disposal behind active iteration. */
function ownedPcm(
  releases: ReleaseSet,
  input: Demuxer,
  decoder: Decoder,
  owner?: { stop(): void; check(): void; signal?: AbortSignal },
  originFrame = 0n,
  seek?: {
    origin: bigint;
    restart(): Promise<{ input: Demuxer; decoder: Decoder }>;
  },
): InputPcm {
  const heartbeat = acquireHeartbeat();
  releases.add('heartbeat', () => heartbeat[Symbol.dispose](), 3);
  let skipFrames = originFrame;
  let eof = false, decoded = false;
  const eofReached = new AbortController();
  const durationMs = inputDuration(input);
  let complete!: () => void;
  const completion = new Promise<void>((resolve) => complete = resolve);
  let closing: Promise<void> | undefined;
  const close = () =>
    closing ??= (async () => {
      try {
        await releaseOrThrow(releases, 'PCM release failed');
      } finally {
        complete();
      }
    })();
  const iterator = (async function* () {
    try {
      owner?.check();
      while (true) {
        let trimming = !!seek, retry = false, reliable = true;
        let previousEnd: bigint | undefined;
        const packets = async function* () {
          for await (const packet of input.packets(input.audio()!.index)) {
            // node-av extrapolates missing decoded PTS. Such a value cannot
            // establish a seek landing position after a discontinuity.
            if (packet && packet.pts === AV_NOPTS_VALUE) reliable = false;
            yield packet;
          }
        };
        for await (const frame of decoder.frames(packets())) {
          if (frame === null) continue;
          try {
            owner?.check();
            if (frame.nbSamples <= 0) continue;
            decoded = true;
            const frames = BigInt(frame.nbSamples);
            if (trimming) {
              const timestamp = pcmTimestamp(frame.pts, frame.timeBase);
              const at = timestamp === null ? null : timestamp - seek!.origin;
              if (
                !reliable || at === null || at > originFrame ||
                previousEnd !== undefined && at !== previousEnd
              ) {
                retry = true;
                break;
              }
              previousEnd = at + frames;
              skipFrames = originFrame - at;
            }
            if (skipFrames >= frames) {
              skipFrames -= frames;
              continue;
            }
            const bytes = frame.nbSamples * PCM_BYTES_PER_SAMPLE;
            const plane = frame.data?.[0];
            if (!plane || plane.length < bytes) {
              throw new Error('Decoded PCM has incomplete stereo frames');
            }
            const chunk = new Uint8Array(
              bytes - Number(skipFrames) * PCM_BYTES_PER_SAMPLE,
            );
            chunk.set(
              plane.subarray(Number(skipFrames) * PCM_BYTES_PER_SAMPLE, bytes),
            );
            skipFrames = 0n;
            trimming = false;
            yield chunk;
          } finally {
            frame.free();
          }
        }
        // Proven timestamps up to EOF show that nothing is left at the origin.
        if (seek && (retry || trimming && previousEnd === undefined)) {
          // Nothing was yielded from an unproven origin. Retire this complete
          // native attempt before acquiring a fresh decoder from the beginning.
          const reopened = await seek.restart();
          input = reopened.input;
          decoder = reopened.decoder;
          seek = undefined;
          skipFrames = originFrame;
          decoded = false;
          owner?.check();
          continue;
        }
        break;
      }
      owner?.check();
      // Only sound before the origin makes an empty rest the natural end.
      if (originFrame > 0n && !decoded) throw new Error('No decodable audio');
      eof = true;
      eofReached.abort();
    } catch (error) {
      owner?.check(); // Native EIO/EOF must not hide the original byte failure.
      throw error;
    } finally {
      await close();
    }
  })();
  const result: InputPcm = {
    originFrame,
    eofReached: eofReached.signal,
    get eof() {
      return eof;
    },
    completion,
    durationMs,
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => iterator.next(),
    async return() {
      owner?.stop();
      try {
        return await iterator.return();
      } finally {
        await close();
      }
    },
  };
  const retire = () => {
    void result.return().catch(() => {});
  };
  owner?.signal?.addEventListener('abort', retire, { once: true });
  releases.add(
    'PCM abort callback',
    () => owner?.signal?.removeEventListener('abort', retire),
    -3,
  );
  if (owner?.signal?.aborted) retire();
  return Object.freeze(result);
}

// Artwork's native boundary. Callers inspect image headers and admit work first.
// Fresh frames intentionally carry neither EXIF orientation nor ICC side data.
function imageFrame(
  width: number,
  height: number,
  format: AVPixelFormat,
): Frame {
  const frame = new Frame();
  frame.alloc();
  frame.width = width;
  frame.height = height;
  frame.format = format;
  frame.timeBase = { num: 1, den: 1000 };
  frame.pts = 0n;
  FFmpegError.throwIfError(frame.allocBuffer(), 'allocate artwork frame');
  return frame;
}

async function scaleImage(
  frame: Frame,
  width: number,
  height: number,
  format: AVPixelFormat,
): Promise<Frame> {
  const result = imageFrame(width, height, format);
  try {
    using scaler = new SoftwareScaleContext();
    scaler.getContext(
      frame.width,
      frame.height,
      frame.format as AVPixelFormat,
      width,
      height,
      format,
      SWS_BICUBIC,
    );
    FFmpegError.throwIfError(
      await scaler.scaleFrame(result, frame),
      'scale artwork',
    );
    return result;
  } catch (error) {
    result.free();
    throw error;
  }
}

async function encodeImage(
  frame: Frame,
  format: 'png' | 'jpeg',
  quality: number,
): Promise<Uint8Array> {
  // mjpeg uses qscale 2..31, inverse to the human-facing 1..100 quality.
  const qscale = Math.round(31 - quality * 29 / 100);
  await using encoder = await Encoder.create(
    Codec.findEncoderByName(
      format === 'png' ? FF_ENCODER_PNG : FF_ENCODER_MJPEG,
    )!,
    {
      context: {
        threadCount: 1, // else one per processor core, for a single picture
        ...(format === 'jpeg'
          ? {
            flags: AV_CODEC_FLAG_QSCALE,
            globalQuality: qscale * FF_QP2LAMBDA,
          }
          : {}),
      },
    },
  );
  const chunks: Buffer[] = [];
  for (const item of [frame, null]) {
    for (const packet of await encoder.encodeAll(item)) {
      try {
        if (packet.data) chunks.push(Buffer.from(packet.data));
      } finally {
        packet.free();
      }
    }
  }
  if (!chunks.length) throw new Error('Artwork encoder returned no bytes');
  return Buffer.concat(chunks);
}

/** Encode owned packed RGBA through the same native boundary as other artwork. */
export async function encodeImagePixels(
  pixels: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  using _heartbeat = acquireHeartbeat();
  if (
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width < 1 || height < 1 || pixels.length !== width * height * 4
  ) throw new Error('Invalid packed artwork pixels');
  using frame = imageFrame(width, height, AV_PIX_FMT_RGBA);
  for (let row = 0; row < height; row++) {
    frame.data![0].set(
      pixels.subarray(row * width * 4, (row + 1) * width * 4),
      row * frame.linesize[0],
    );
  }
  return await encodeImage(frame, 'png', 75);
}

/** First-frame, straight RGBA, packed into JS-owned memory before native disposal. */
export async function imagePixels(
  bytes: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  using _heartbeat = acquireHeartbeat();
  await using input = await Demuxer.open(Buffer.from(bytes));
  const stream = input.video();
  if (!stream) throw new Error('Image has no video stream');
  await using decoder = await createDecoder(stream, 'picture');
  for await (const frame of decoder.frames(input.packets(stream.index))) {
    if (!frame) continue;
    try {
      using rgba = await scaleImage(frame, width, height, AV_PIX_FMT_RGBA);
      const pixels = new Uint8Array(width * height * 4);
      const source = rgba.data![0];
      for (let row = 0; row < height; row++) {
        pixels.set(
          source.subarray(
            row * rgba.linesize[0],
            row * rgba.linesize[0] + width * 4,
          ),
          row * width * 4,
        );
      }
      return pixels;
    } finally {
      frame.free();
    }
  }
  throw new Error('Image has no decoded frame');
}

export async function resizeImage(
  bytes: Uint8Array,
  width: number,
  height: number,
  format: 'png' | 'jpeg',
  quality: number,
): Promise<Uint8Array> {
  using _heartbeat = acquireHeartbeat();
  await using input = await Demuxer.open(Buffer.from(bytes));
  const stream = input.video();
  if (!stream) throw new Error('Image has no video stream');
  await using decoder = await createDecoder(stream, 'picture');
  for await (const frame of decoder.frames(input.packets(stream.index))) {
    if (!frame) continue;
    try {
      using scaled = await scaleImage(
        frame,
        width,
        height,
        format === 'png' ? AV_PIX_FMT_RGBA : AV_PIX_FMT_YUVJ420P,
      );
      return await encodeImage(scaled, format, quality);
    } finally {
      frame.free();
    }
  }
  throw new Error('Image has no decoded frame');
}

/** Navidrome resolve.go:415-421: ABBA for two, ABCA for three; one tile alone. */
export async function playlistImage(
  images: Uint8Array[],
  tileSize: number,
): Promise<Uint8Array> {
  using _heartbeat = acquireHeartbeat();
  const tiles: Frame[] = [];
  try {
    for (const bytes of images) {
      try {
        await using input = await Demuxer.open(Buffer.from(bytes));
        const stream = input.video();
        if (!stream) continue;
        await using decoder = await createDecoder(stream, 'picture');
        for await (const frame of decoder.frames(input.packets(stream.index))) {
          if (!frame) continue;
          try {
            using rgba = await scaleImage(
              frame,
              frame.width,
              frame.height,
              AV_PIX_FMT_RGBA,
            );
            // Center crop at the owning image boundary, not per-quadrant offsets.
            const side = Math.min(rgba.width, rgba.height);
            using cropped = imageFrame(side, side, AV_PIX_FMT_RGBA);
            const src = rgba.data![0], dst = cropped.data![0];
            const x = Math.floor((rgba.width - side) / 2),
              y = Math.floor((rgba.height - side) / 2);
            for (let row = 0; row < side; row++) {
              dst.set(
                src.subarray(
                  (y + row) * rgba.linesize[0] + x * 4,
                  (y + row) * rgba.linesize[0] + (x + side) * 4,
                ),
                row * cropped.linesize[0],
              );
            }
            tiles.push(
              await scaleImage(
                cropped,
                tileSize / 2,
                tileSize / 2,
                AV_PIX_FMT_RGBA,
              ),
            );
          } finally {
            frame.free();
          }
          break;
        }
      } catch { /* Navidrome resolve.go:399-403 skips an undecodable tile. */ }
    }
    if (!tiles.length) throw new Error('No playlist tiles');
    const order = tiles.length === 1
      ? [0]
      : tiles.length === 2
      ? [0, 1, 1, 0]
      : tiles.length === 3
      ? [0, 1, 2, 0]
      : [0, 1, 2, 3];
    const side = order.length === 1 ? tileSize / 2 : tileSize;
    using canvas = imageFrame(side, side, AV_PIX_FMT_RGBA);
    for (const [pos, index] of order.entries()) {
      const tile = tiles[index], dst = canvas.data![0], src = tile.data![0];
      const x = pos % 2 * tile.width, y = Math.floor(pos / 2) * tile.height;
      for (let row = 0; row < tile.height; row++) {
        dst.set(
          src.subarray(
            row * tile.linesize[0],
            row * tile.linesize[0] + tile.width * 4,
          ),
          (y + row) * canvas.linesize[0] + x * 4,
        );
      }
    }
    return await encodeImage(canvas, 'png', 75);
  } finally {
    for (const frame of tiles) frame.free();
  }
}

/** Best-effort animated GIF conversion; callers retain original on any failure. */
export async function animatedImage(
  bytes: Uint8Array,
  size: number,
  quality: number,
): Promise<Uint8Array> {
  using _heartbeat = acquireHeartbeat();
  const codec = Codec.findEncoderByName(FF_ENCODER_LIBWEBP_ANIM);
  if (!codec) throw new Error('No animated WebP encoder');
  await using input = await Demuxer.open(Buffer.from(bytes));
  const stream = input.video();
  if (!stream) throw new Error('No GIF stream');
  await using decoder = await createDecoder(stream, 'picture');
  await using encoder = await Encoder.create(codec, {
    options: { quality },
    autoFormat: true,
  });
  const chunks: Buffer[] = [];
  await using output = await Muxer.open({
    write(chunk) {
      chunks.push(Buffer.from(chunk));
      return chunk.length;
    },
  }, { format: 'webp' });
  const index = output.addStream(encoder);
  async function* frames() {
    for await (const frame of decoder.frames(input.packets(stream!.index))) {
      // node-av encoders flush only on an explicit EOF, not iterator completion.
      if (!frame) {
        yield null;
        continue;
      }
      try {
        const ratio = Math.min(1, size / Math.max(frame.width, frame.height));
        using scaled = await scaleImage(
          frame,
          Math.max(1, Math.floor(frame.width * ratio)),
          Math.max(1, Math.floor(frame.height * ratio)),
          AV_PIX_FMT_RGBA,
        );
        scaled.pts = frame.pts;
        scaled.duration = frame.duration;
        scaled.timeBase = frame.timeBase;
        yield scaled;
      } finally {
        frame.free();
      }
    }
  }
  for await (const packet of encoder.packets(frames())) {
    if (!packet) continue;
    try {
      await output.writePacket(packet, index);
    } finally {
      packet.free();
    }
  }
  await output.close();
  return Buffer.concat(chunks);
}

const TS_CLOCK = 90_000;

function hlsTimestamp(
  pts: bigint,
  timeBase: { num: number; den: number },
): number | null {
  if (pts === AV_NOPTS_VALUE || timeBase.num <= 0 || timeBase.den <= 0) {
    return null;
  }
  const ticks = Number(avRescaleQ(pts, timeBase, { num: 1, den: TS_CLOCK }));
  return Number.isSafeInteger(ticks) ? ticks : null;
}

/** Use video duration since the container summary can include padding or
 * longer audio. */
async function scanHlsTiming(
  input: Demuxer,
  video: AvStream,
  signal: AbortSignal,
): Promise<HlsTimingFacts> {
  const times: number[] = [];
  const keyframes: number[] = [];
  const aac = new Set(
    input.streams.filter((stream) =>
      stream.codecpar.codecType === AVMEDIA_TYPE_AUDIO &&
      stream.codecpar.codecId === AV_CODEC_ID_AAC
    ).map((stream) => stream.index),
  );
  let audioStart = Infinity;
  let audioReliable = true;
  let videoReliable = true;
  let previousDts = -Infinity;
  let end = -Infinity;
  for await (const packet of input.packets()) {
    if (!packet) continue;
    try {
      signal.throwIfAborted();
      if (packet.streamIndex === video.index) {
        const pts = hlsTimestamp(packet.pts, video.timeBase);
        if (pts === null) return {};
        times.push(pts);
        if (packet.isKeyframe) keyframes.push(pts);
        const dts = hlsTimestamp(packet.dts, video.timeBase);
        if (dts === null || dts <= previousDts || dts > pts) {
          // The stream-copy mux path can rewrite invalid DTS and PTS.
          videoReliable = false;
        } else {
          previousDts = dts;
        }
        if (packet.duration <= 0n) videoReliable = false;
        const packetEnd = hlsTimestamp(
          packet.pts + packet.duration,
          video.timeBase,
        );
        if (packetEnd !== null) end = Math.max(end, packetEnd);
      } else if (aac.has(packet.streamIndex)) {
        const pts = hlsTimestamp(packet.pts, packet.timeBase);
        if (pts === null || packet.pts !== packet.dts) audioReliable = false;
        else audioStart = Math.min(audioStart, pts);
      }
    } finally {
      packet.free();
    }
  }
  if (!times.length) return {};
  const firstPacket = times[0];
  times.sort((a, b) => a - b);
  const origin = times[0];
  if (end <= times.at(-1)!) return {};
  function relativeSec(ticks: number) {
    return (ticks - origin) / TS_CLOCK;
  }
  return {
    durationSec: relativeSec(end),
    frameTimesSec: times.map(relativeSec),
    ...(firstPacket === origin && videoReliable && audioReliable
      ? {
        audioLeadSec: Math.max(0, -relativeSec(audioStart)),
        remuxKeyframesSec: keyframes.map(relativeSec),
      }
      : {}),
  };
}

async function probeDimensions(
  path: string,
  signal: AbortSignal,
): Promise<HlsDimensions | null> {
  using _heartbeat = acquireHeartbeat();
  try {
    await using input = await openMedia(path, false, {
      signal,
      // Dimensions may need initial stream data, but never duration seeking.
      options: { skip_estimate_duration_from_pts: true },
    });
    const video = movingVideoStream(input.streams);
    if (!video) return null;
    signal.throwIfAborted();
    return {
      width: video.codecpar.width,
      height: video.codecpar.height,
    };
  } catch {
    return null;
  }
}

/** Read packet headers once, across all cache-miss renditions of this source. */
async function probeTiming(
  path: string,
  signal: AbortSignal,
): Promise<HlsTimingFacts> {
  using _heartbeat = acquireHeartbeat();
  try {
    await using input = await openMedia(path, false, { signal });
    const video = movingVideoStream(input.streams);
    if (!video) return {};
    return {
      sourceKbps: input.bitRate > 0 ? input.bitRate : undefined,
      ...await scanHlsTiming(input, video, signal).catch(() => ({})),
    };
  } catch {
    return {};
  }
}

/** Snap the shared nominal deadlines to frames that can carry an IDR.
 * A timestamp gap spanning more than one deadline cannot be cut twice. */
function planHlsEncode(source: HlsSourceFacts, seconds: number) {
  const { frameTimesSec: times, durationSec } = source;
  if (!times || !durationSec || durationSec / seconds > times.length) {
    return null;
  }
  const nominal = planFixedSegments(durationSec, seconds);
  if (!nominal) return null;
  const cuts: number[] = [];
  let index = 0;
  for (let boundary = 1; boundary < nominal.length; boundary++) {
    while (times[index] < boundary * seconds) index++;
    const time = times[index];
    if (time === undefined || time === cuts.at(-1)) return null;
    cuts.push(time);
  }
  const starts = [0, ...cuts];
  const durations = starts.map((start, index) =>
    (starts[index + 1] ?? durationSec) - start
  );
  return { cuts, durations };
}

function plannedHlsFrame(
  cuts: readonly number[] | undefined,
  seconds: number,
): (frame: Frame) => void {
  let origin: number | undefined;
  let boundary = 0;
  return function forceKeyFrame(frame) {
    const pts = hlsTimestamp(frame.pts, frame.timeBase);
    if (pts === null) return;
    origin ??= pts;
    const next = cuts ? cuts[boundary] : (boundary + 1) * seconds;
    if (next !== undefined && pts - origin >= Math.round(next * TS_CLOCK)) {
      frame.pictType = AV_PICTURE_TYPE_I;
      boundary++;
    }
  };
}

export function createMedia(
  log: Log = scopedLog('media'),
  state?: Pick<State, 'declare' | 'getTyped'>,
): Media {
  for (const [format, profile] of Object.entries(TRANSCODE_PROFILES)) {
    state?.declare(`media.transcode.${format}.bitRateKbps`, {
      type: 'integer',
      minimum: 1,
      default: profile.bitRateKbps,
    });
  }
  const bitrate = async (format: string) =>
    Number(
      await state?.getTyped(`media.transcode.${format}.bitRateKbps`) ??
        TRANSCODE_PROFILES[format].bitRateKbps,
    );
  const hls = createHlsCache(encodeHls, probeDimensions, {
    state,
    probeTiming,
  });
  async function videoDimensionLimit() {
    return Number(
      await state?.getTyped('media.hls.maxDimension') ?? HLS_MAX_DIMENSION,
    );
  }
  for (const [name, value] of Object.entries(INPUT_LIMITS)) {
    state?.declare(`media.input.${name}`, {
      type: 'integer',
      minimum: 1,
      default: value,
    });
  }

  async function encodeHls(
    path: string,
    dir: string,
    options: HlsOptions,
    config: HlsEncodingSettings,
    publish: HlsPublisher,
    signal: AbortSignal,
    source: HlsSourceFacts,
  ): Promise<HlsDimensions | null> {
    using _heartbeat = acquireHeartbeat();
    try {
      signal.throwIfAborted();
      await using input = await openMedia(path, true, { signal });
      const video = movingVideoStream(input.streams);
      const audio = options.audioTrack === undefined
        ? input.audio()
        : input.streams.find(
          (s) =>
            s.index === options.audioTrack &&
            s.codecpar.codecType === AVMEDIA_TYPE_AUDIO,
        );
      if (!video || (options.audioTrack !== undefined && !audio)) return null;
      const { width, height } = hlsDimensions(
        source,
        options,
        config,
      );
      const facts = { width, height };
      const encode = options.kbps !== undefined ||
        width !== video.codecpar.width || height !== video.codecpar.height ||
        video.codecpar.codecId !== AV_CODEC_ID_H264 ||
        (audio && audio.codecpar.codecId !== AV_CODEC_ID_AAC);
      const plan = encode ? planHlsEncode(source, config.segmentSeconds) : null;
      const durations = encode ? plan?.durations : planRemuxSegments(
        source.remuxKeyframesSec ?? [],
        source.durationSec ?? 0,
        config.segmentSeconds,
        source.audioLeadSec,
      );
      if (durations) {
        publish.plan(
          facts,
          durations.map((duration) => Number(duration.toFixed(6))),
          estimateBandwidth(options, {
            videoKbps: config.videoKbps,
            audioKbps: audio ? config.audioKbps : 0,
            sourceKbps: encode ? undefined : source.sourceKbps,
          }),
        );
      }
      const forceKeyFrame = plannedHlsFrame(plan?.cuts, config.segmentSeconds);
      using vd = encode ? await createDecoder(video, 'video') : undefined;
      using ad = encode && audio
        ? await createDecoder(audio, 'audio')
        : undefined;
      using ve = encode
        ? await Encoder.create(FF_ENCODER_LIBX264, {
          context: {
            bitRate: `${options.kbps ?? config.videoKbps}k`,
            rcMinRate: options.kbps === undefined ? 0 : `${options.kbps}k`,
            rcMaxRate: `${options.kbps ?? config.videoKbps}k`,
            rcBufferSize: `${(options.kbps ?? config.videoKbps) * 2}k`,
            threadCount: config.threads,
            maxBFrames: 0,
          },
          preserveFramePictType: true,
          options: {
            preset: config.preset,
            'forced-idr': true,
            ...(options.kbps === undefined ? { crf: config.quality } : {}),
            'x264-params': options.kbps === undefined
              ? 'keyint=infinite:scenecut=0:nal-hrd=vbr'
              : 'keyint=infinite:scenecut=0:nal-hrd=cbr:filler=1',
          },
        })
        : undefined;
      using ae = encode && audio
        ? await Encoder.create(FF_ENCODER_AAC, {
          autoResample: true,
          context: { bitRate: `${config.audioKbps}k` },
        })
        : undefined;
      await using output = await Muxer.open(`${dir}/index.m3u8`, {
        format: 'hls',
        input,
        // The native write must finish before the cache checks for a rename.
        useAsyncWrite: false,
        options: {
          // node-av uses AV_OPT_TYPE_DURATION, whose numeric unit is µs.
          // This is a library option, not the CLI's seconds-valued string.
          hls_time: config.segmentSeconds * AV_TIME_BASE,
          hls_list_size: 0,
          hls_playlist_type: 'vod',
          hls_flags: 'temp_file',
          hls_segment_filename: `${dir}/seg%d.ts`,
        },
        configure(ctx) {
          for (const stream of ctx.streams) stream.codecpar.codecTag = 0;
        },
      });
      const vi = ve
        ? output.addStream(ve, { inputStream: video })
        : output.addStream(video);
      const ai = ae
        ? output.addStream(ae, { inputStream: audio })
        : audio
        ? output.addStream(audio)
        : -1;
      const write = async (
        encoder: Encoder,
        frame: Frame | null,
        index: number,
      ) => {
        signal.throwIfAborted();
        const packets = await encoder.encodeAll(frame);
        try {
          for (const packet of packets) {
            signal.throwIfAborted();
            await output.writePacket(packet, index);
            // Interleaving can flush a video boundary on an audio write.
            await publish.progress();
          }
        } finally {
          for (const packet of packets) packet.free();
        }
      };
      const decode = async (
        decoder: Decoder,
        encoder: Encoder,
        packet: Parameters<Decoder['decodeAll']>[0],
        index: number,
      ) => {
        signal.throwIfAborted();
        const frames = await decoder.decodeAll(packet);
        try {
          for (const frame of frames) {
            signal.throwIfAborted();
            if (index === vi) {
              using scaled = await scaleImage(
                frame,
                width,
                height,
                AV_PIX_FMT_YUV420P,
              );
              scaled.pts = frame.pts;
              scaled.duration = frame.duration;
              scaled.timeBase = frame.timeBase;
              forceKeyFrame(scaled);
              await write(encoder, scaled, index);
            } else await write(encoder, frame, index);
          }
        } finally {
          for (const frame of frames) frame.free();
        }
      };
      for await (const packet of input.packets()) {
        if (!packet) continue;
        try {
          signal.throwIfAborted();
          const isVideo = packet.streamIndex === video.index;
          if (!isVideo && packet.streamIndex !== audio?.index) continue;
          const index = isVideo ? vi : ai;
          if (encode) {
            await decode(
              isVideo ? vd! : ad!,
              isVideo ? ve! : ae!,
              packet,
              index,
            );
          } else {
            await output.writePacket(packet, index);
            await publish.progress();
          }
        } finally {
          packet.free();
        }
      }
      signal.throwIfAborted();
      if (encode) {
        await decode(vd!, ve!, null, vi);
        if (ad && ae) await decode(ad, ae, null, ai);
        await write(ve!, null, vi);
        if (ae) await write(ae, null, ai);
      }
      await output.close();
      return facts;
    } catch (error) {
      log.event('media_failed', { operation: 'hls', path, error });
      return null;
    }
  }

  const media: Media = {
    ...hls,
    hlsSegmentSignal,
    async probeInputDuration(bytes, size, signal) {
      using _heartbeat = acquireHeartbeat();
      signal.throwIfAborted();
      const probeBytes = Number(
        await state?.getTyped('media.input.probeBytes') ??
          INPUT_LIMITS.probeBytes,
      );
      const found = await Demuxer.probeFormat(
        Buffer.from(bytes.subarray(0, probeBytes)),
      );
      const format = found && found.confidence > 25 &&
        INPUT_FORMATS.find((name) => found.format.split(',').includes(name));
      if (!format) throw new Error('Unrecognized core media input format');
      let at = 0;
      await using input = await Demuxer.open({
        read(count) {
          signal.throwIfAborted();
          if (at === bytes.length) return null;
          const part = Buffer.from(bytes.subarray(at, at + count));
          at += part.length;
          return part;
        },
        seek(offset, whence) {
          signal.throwIfAborted();
          if (whence === AVSEEK_SIZE) return BigInt(size);
          const next = Number(offset) +
            (whence === AVSEEK_CUR ? at : whence === AVSEEK_END ? size : 0);
          if (
            ![AVSEEK_SET, AVSEEK_CUR, AVSEEK_END].includes(whence) ||
            !Number.isSafeInteger(next) || next < 0 || next > bytes.length
          ) return -1;
          at = next;
          return BigInt(at);
        },
      }, { format, signal, options: coreInputOptions(probeBytes) });
      signal.throwIfAborted();
      if (!input.audio()) throw new Error('Media input has no audio');
      return inputDuration(input);
    },
    async decodeInputPcm(source, opts = {}) {
      using _heartbeat = acquireHeartbeat();
      const abort = new AbortController();
      const signal = abort.signal;
      const releases = createReleaseSet();
      releases.add('source', () => source.close(), 0);
      let reader: ReadableStreamDefaultReader<Uint8Array>;
      try {
        reader = source.body.getReader();
      } catch (error) {
        await releaseOrThrow(releases, 'PCM acquisition rollback failed', {
          error,
        });
        throw error;
      }
      let failure: { error: unknown } | undefined;
      let pending: Uint8Array = new Uint8Array(0);
      let timer: ReturnType<typeof setTimeout> | undefined;
      releases.add('reader cancellation', async () => {
        try {
          await reader.cancel();
        } catch (error) {
          // An errored stream rejects cancel with its existing read failure.
          // That is the operation outcome, not a second failed acquisition.
          if (
            error !== failure?.error &&
            (!signal.aborted || error !== signal.reason)
          ) {
            throw error;
          }
        }
      }, -2);
      releases.add('reader lock', () => {
        reader.releaseLock();
        pending = new Uint8Array(0);
      }, -1);
      const cancelRead = () => {
        void reader.cancel(signal.reason).catch(() => {});
      };
      const onAbort = () => abort.abort(opts.signal!.reason);
      signal.addEventListener('abort', cancelRead, { once: true });
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      releases.add('source callbacks', () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        signal.removeEventListener('abort', cancelRead);
      }, -3);
      if (opts.signal?.aborted) onAbort();
      const check = () => {
        signal.throwIfAborted();
        if (failure) throw failure.error;
      };
      try {
        const originFrame = pcmOrigin(opts);
        const limits = { ...INPUT_LIMITS };
        for (const name of Object.keys(limits) as (keyof typeof limits)[]) {
          limits[name] = Number(
            await state?.getTyped(`media.input.${name}`) ?? limits[name],
          );
        }
        check();
        timer = setTimeout(
          () =>
            abort.abort(
              new DOMException('Media input open timed out', 'TimeoutError'),
            ),
          limits.openTimeoutMs,
        );
        let opening = true;
        let readBytes = 0;
        const read = async (size: number): Promise<Buffer | null> => {
          check();
          while (!pending.length) {
            const part = await reader.read();
            check();
            if (part.done) return null;
            if (part.value.length > limits.bufferBytes) {
              throw new Error('Media input chunk exceeds buffer limit');
            }
            pending = part.value;
          }
          const count = Math.min(size, pending.length);
          if (opening && readBytes + count > limits.openBytes) {
            throw new Error('Media input open byte limit exceeded');
          }
          const result = Buffer.from(pending.subarray(0, count));
          pending = pending.subarray(count);
          if (opening) readBytes += count;
          return result;
        };
        const probe = Buffer.alloc(limits.probeBytes);
        let probed = 0;
        let format: string | undefined;
        let target = Math.min(2048, limits.probeBytes);
        while (true) {
          let eof = false;
          while (probed < target) {
            const part = await read(target - probed);
            if (!part) {
              eof = true;
              break;
            }
            probe.set(part, probed);
            probed += part.length;
          }
          const found = await Demuxer.probeFormat(probe.subarray(0, probed));
          check();
          if (found && found.confidence > 25) {
            format = INPUT_FORMATS.find((name) =>
              found.format.split(',').includes(name)
            );
            if (!format) throw new Error('Unsupported core media input format');
            break;
          }
          if (eof || target === limits.probeBytes) {
            throw new Error('Unrecognized core media input format');
          }
          target = Math.min(target * 2, limits.probeBytes);
        }
        let prefix = probe.subarray(0, probed);
        const input = await Demuxer.open({
          async read(size) {
            try {
              check();
              if (prefix.length) {
                const result = prefix.subarray(0, size);
                prefix = prefix.subarray(result.length);
                return result;
              }
              return await read(size);
            } catch (error) {
              failure ??= { error };
              return AVERROR_EIO;
            }
          },
        }, {
          format,
          signal,
          options: coreInputOptions(limits.probeBytes),
        });
        releases.add('input', () => input.close(), 2);
        check();
        const decoder = await pcmDecoder(input, signal);
        releases.add('decoder', () => decoder[Symbol.dispose](), 1);
        check();
        opening = false;
        clearTimeout(timer);
        const stream = ownedPcm(releases, input, decoder, {
          signal,
          stop: () =>
            abort.abort(new DOMException('PCM input cancelled', 'AbortError')),
          check,
        }, originFrame);
        return stream;
      } catch (error) {
        const reason = signal.aborted ? signal.reason : failure?.error ?? error;
        abort.abort(reason);
        // Detach callbacks before the exhaustive source/native rollback.
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        signal.removeEventListener('abort', cancelRead);
        await releaseOrThrow(releases, 'PCM acquisition rollback failed', {
          error: reason,
        });
        throw reason;
      }
    },
    async captions(path, index, format) {
      using _heartbeat = acquireHeartbeat();
      try {
        await using input = await openMedia(path, false);
        const stream = input.streams.find((s) => s.index === index);
        if (!stream || stream.codecpar.codecType !== AVMEDIA_TYPE_SUBTITLE) {
          return null;
        }
        const codec = avGetCodecName(stream.codecpar.codecId);
        if (!codec || !TEXT_SUBTITLES.has(codec)) return null;
        const cues: CaptionCue[] = [];
        for await (const packet of input.packets(index)) {
          if (!packet) continue;
          try {
            const data = packet.data;
            if (!data || packet.pts === AV_NOPTS_VALUE) continue;
            let text = codec === 'mov_text'
              ? data.subarray(2, 2 + data.readUInt16BE(0)).toString('utf8')
              : data.toString('utf8');
            if (codec === 'ass' || codec === 'ssa') {
              // FFmpeg's ASS packet: ReadOrder,Layer,Style,Name,MarginL,R,V,Effect,Text.
              text = text.split(',').slice(8).join(',')
                .replace(/\{[^}]*\}/g, '').replaceAll('\\N', '\n').replaceAll(
                  '\\n',
                  '\n',
                ).replaceAll('\\h', ' ');
            }
            const unit = stream.timeBase.num / stream.timeBase.den * 1000;
            if (text) {
              cues.push({
                start: Number(packet.pts) * unit,
                end: Number(packet.pts + packet.duration) * unit,
                text,
              });
            }
          } finally {
            packet.free();
          }
        }
        return renderCaptions(cues, format);
      } catch {
        return null;
      }
    },
    async describeAudio(path, { sound } = { sound: false }) {
      using _heartbeat = acquireHeartbeat();
      try {
        await using input = await openMedia(path, sound);
        const audio = input.audio();
        if (!audio) return null;
        const p = audio.codecpar;
        const codecName = avGetCodecName(p.codecId);
        if (!codecName) return null;
        const codec = Codec.findDecoder(p.codecId);
        const profile = codec?.profiles?.find((entry) =>
          entry.profile === p.profile
        )?.name;
        const container = input.formatName.split(',');
        const suffix = extname(path).slice(1).toLowerCase();
        return {
          protocol: 'http',
          container: container.includes('mov')
            ? (suffix === 'm4a' ? 'm4a' : 'mp4')
            : container.includes(suffix)
            ? suffix
            : container[0],
          codec: codecName,
          ...(p.channelLayout.nbChannels > 0
            ? { audioChannels: p.channelLayout.nbChannels }
            : {}),
          ...(p.bitRate > 0n ? { audioBitrate: Number(p.bitRate) } : {}),
          ...(profile ? { audioProfile: profile } : {}),
          ...(p.sampleRate > 0 ? { audioSamplerate: p.sampleRate } : {}),
          ...((p.bitsPerRawSample || p.bitsPerCodedSample) > 0
            ? { audioBitdepth: p.bitsPerRawSample || p.bitsPerCodedSample }
            : {}),
        };
      } catch {
        return null;
      }
    },

    async audioProfiles() {
      using _heartbeat = acquireHeartbeat();
      const profiles: AudioProfile[] = [];
      for (const [format, profile] of Object.entries(TRANSCODE_PROFILES)) {
        const codec = Codec.findEncoderByName(profile.encoder);
        if (!codec) continue;
        profiles.push({
          format,
          container: profile.muxer === 'adts' ? 'aac' : profile.muxer,
          codec: format === 'ogg' ? 'vorbis' : format,
          contentType: profile.contentType,
          bitRateKbps: await bitrate(format),
          sampleRates: codec.supportedSamplerates,
          channelCounts: codec.channelLayouts?.map((layout) =>
            layout.nbChannels
          ) ?? null,
        });
      }
      return profiles;
    },

    async fingerprint(file) {
      using _heartbeat = acquireHeartbeat();
      const { path, files } = typeof file === 'string'
        ? { path: file, files: undefined }
        : file;
      const input = await openMedia(path, false, undefined, files);
      try {
        const audio = input.audio(0);
        if (audio === undefined) return { fingerprint: null, pcmMd5: null };
        for (const stream of input.streams) {
          if (stream.index !== audio.index) stream.discard = AVDISCARD_ALL;
        }
        const params = audio.codecpar;
        const hash = createHash('sha256');
        hash.update(`melofon-afp/1\0${avGetCodecName(params.codecId)}\0`);
        const format = new Uint8Array(8);
        const view = new DataView(format.buffer);
        view.setUint32(0, params.sampleRate, true);
        view.setUint32(4, params.channelLayout.nbChannels, true);
        hash.update(format);
        let pcmMd5: string | null = null;
        if (params.codecId === AV_CODEC_ID_FLAC) {
          const md5 = params.extradata?.subarray(18, 34);
          if (md5?.length === 16 && md5.some((b) => b !== 0)) {
            pcmMd5 = md5.toString('hex');
          }
        }
        const mpeg = [AV_CODEC_ID_MP1, AV_CODEC_ID_MP2, AV_CODEC_ID_MP3]
          .includes(params.codecId);
        let first = true;
        let bytes = 0;
        for await (const packet of input.packets(audio.index)) {
          if (packet === null) continue;
          try {
            const data = packet.data;
            if (data === null || data.length === 0) continue;
            const payload = mpeg ? mpegFrame(data, first) : data;
            first = false;
            if (payload !== null) {
              hash.update(payload);
              bytes += payload.length;
            }
          } finally {
            packet.free();
          }
        }
        return {
          fingerprint: bytes === 0 ? null : hash.digest('hex').slice(0, 32),
          pcmMd5,
        };
      } finally {
        await input.close();
      }
    },

    async probe(path, { sound } = { sound: false }) {
      using _heartbeat = acquireHeartbeat();
      let input;
      try {
        input = await openMedia(path, sound);
      } catch {
        return EMPTY; // not a media file FFmpeg recognizes
      }
      try {
        // node-av's duration is fractional seconds (avformat microseconds);
        // 0 means unknown. bitRate is the container bitrate in kbps.
        const seconds = input.duration;
        const audio = input.audio();
        const video = movingVideoStream(input.streams)?.codecpar;
        const bitrateKbps = input.bitRate;
        const tracks = (type: number): MediaTrack[] =>
          input.streams
            .filter((s) => s.codecpar.codecType === type)
            .map((s) => {
              using metadata = s.metadata;
              return {
                index: s.index,
                codec: avGetCodecName(s.codecpar.codecId),
                language: metadata?.get('language') || null,
                title: metadata?.get('title') || null,
                ...(type === AVMEDIA_TYPE_AUDIO
                  ? { channels: s.codecpar.channelLayout.nbChannels }
                  : {}),
              };
            });
        return {
          ...(video
            ? {
              audioStreams: tracks(AVMEDIA_TYPE_AUDIO),
              subtitleStreams: tracks(AVMEDIA_TYPE_SUBTITLE),
              ...(video && video.width > 0 && video.height > 0
                ? { videoWidth: video.width, videoHeight: video.height }
                : {}),
            }
            : {}),
          durationMs: seconds > 0 ? Math.round(seconds * 1000) : null,
          hasVideo: video !== undefined,
          hasAudio: audio !== undefined,
          bitrateKbps: bitrateKbps > 0 ? bitrateKbps : null,
          audioCodec: audio === undefined
            ? null
            : audioCodecToken(audio.codecpar.codecId),
        };
      } finally {
        await input.close();
      }
    },

    async transcodeAudio(path, format, opts = {}) {
      using _heartbeat = acquireHeartbeat();
      const profile = TRANSCODE_PROFILES[format];
      if (profile === undefined) return null; // no such target (e.g. flac)
      const bitRateKbps = Math.min(
        await bitrate(format),
        opts.bitRateKbps !== undefined && opts.bitRateKbps > 0
          ? opts.bitRateKbps
          : Infinity,
      );

      // Pre-flight: open, require an audio stream, create the encoder. A
      // failure here is a clean null for the hat's envelope — no byte has
      // been sent. Mid-stream failures truncate the body (Navidrome's rule).
      let input: Demuxer | undefined;
      let decoder: Decoder | undefined;
      let encoder: Encoder;
      let trimStart = 0;
      try {
        input = await openMedia(path, true, { signal: opts.signal });
        const audio = input.audio();
        if (audio === undefined) {
          await input.close();
          return null;
        }
        const start = opts.startSeconds ?? 0;
        if (Number.isSafeInteger(start) && start > 0) {
          const origin = audio.startTime === AV_NOPTS_VALUE
            ? 0n
            : audio.startTime;
          const target = avRescaleQ(
            BigInt(start) * BigInt(AV_TIME_BASE),
            AV_TIME_BASE_Q,
            audio.timeBase,
          ) + origin;
          await seekAudio(input, audio, target, 'Transcode seek');
          trimStart = Number(target) * audio.timeBase.num / audio.timeBase.den;
        }
        decoder = await createDecoder(audio, 'audio');
        // autoResample: decoded frames arrive in whatever rate/format/layout
        // the source carries; the encoder converts to what the codec accepts
        // (ffmpeg's implicit aresample). context.bitRate = the clamped value.
        encoder = await Encoder.create(profile.encoder, {
          autoResample: true,
          context: { bitRate: `${bitRateKbps}k` },
        });
      } catch (err) {
        decoder?.[Symbol.dispose]();
        await input?.close().catch(() => {});
        log.event('media_failed', {
          operation: 'transcodeAudio',
          phase: 'preflight',
          format,
          path,
          error: err,
        });
        return null;
      }

      const abort = new AbortController();
      let done = false;
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let waiting: (() => void) | null = null;
      const cancel = () => {
        done = true;
        const wake = waiting;
        waiting = null;
        wake?.();
        abort.abort();
      };
      opts.signal?.addEventListener('abort', cancel, { once: true });
      if (opts.signal?.aborted) cancel();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        // The consumer drained a chunk: unblock the muxer's write callback
        // (backpressure is desiredSize-driven, client-paced).
        pull() {
          const wake = waiting;
          waiting = null;
          wake?.();
        },
        cancel() {
          cancel();
          return completion;
        },
      });

      let output: Muxer;
      try {
        output = await Muxer.open(
          {
            write: async (chunk: Uint8Array) => {
              if (done) return;
              // FFmpeg may reuse the buffer after the callback — copy.
              controller.enqueue(new Uint8Array(chunk));
              while (
                !done && controller.desiredSize !== null &&
                controller.desiredSize <= 0
              ) {
                await new Promise<void>((resolve) => {
                  waiting = resolve;
                });
              }
            },
          },
          // input carries the tags over (title/artist land in the ID3).
          { format: profile.muxer, input },
        );
      } catch (err) {
        log.event('media_failed', {
          operation: 'transcodeAudio',
          phase: 'muxer',
          format,
          path,
          error: err,
        });
        encoder[Symbol.dispose]();
        decoder[Symbol.dispose]();
        await input.close().catch(() => {});
        opts.signal?.removeEventListener('abort', cancel);
        return null;
      }

      const run = async () => {
        using _heartbeat = acquireHeartbeat();
        const filters = [
          ...(trimStart > 0
            ? [`atrim=start=${trimStart}`, 'asetpts=PTS-STARTPTS']
            : []),
          ...(opts.sampleRate ? [`aresample=${opts.sampleRate}`] : []),
          ...(opts.channels
            ? [`aformat=channel_layouts=${opts.channels}c`]
            : []),
          ...(profile.frameSamples
            ? [`asetnsamples=n=${profile.frameSamples}`]
            : []),
        ];
        const filter = filters.length
          ? createFilter(filters.join(','), 'audio')
          : undefined;
        try {
          // NB: pipeline owns addStream on the muxer — adding one ourselves
          // makes two streams and the muxer rejects the header.
          await (filter
            ? pipeline(input!, decoder!, filter, encoder, output, {
              signal: abort.signal,
            })
            : pipeline(input!, decoder!, encoder, output, {
              signal: abort.signal,
            })).completion;
          if (!done) controller.close();
        } catch (err) {
          if (!done) {
            log.event('media_failed', {
              operation: 'transcodeAudio',
              phase: 'stream',
              format,
              path,
              error: err,
            });
            try {
              controller.error(err);
            } catch { /* stream already closed */ }
          }
        } finally {
          // pipeline closes the muxer on completion; close() is idempotent.
          await output.close().catch(() => {});
          filter?.[Symbol.dispose]();
          encoder[Symbol.dispose]();
          decoder![Symbol.dispose]();
          await input!.close().catch(() => {});
          opts.signal?.removeEventListener('abort', cancel);
        }
      };
      const completion = run();

      return { stream, contentType: profile.contentType, completion };
    },

    videoDimensionLimit,

    async transcodeVideo(path, options = {}) {
      const stop = new AbortController();
      const signal = options.signal
        ? AbortSignal.any([options.signal, stop.signal])
        : stop.signal;
      const ready = Promise.withResolvers<boolean>();
      let started = false;
      let cancelled = false;
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let waiting: (() => void) | undefined;
      function wake() {
        const resume = waiting;
        waiting = undefined;
        resume?.();
      }
      signal.addEventListener('abort', wake, { once: true });
      const stream = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        },
        pull: wake,
        cancel(reason) {
          cancelled = true;
          stop.abort(reason);
          return completion;
        },
      });
      async function write(chunk: Uint8Array) {
        if (signal.aborted) return;
        controller.enqueue(new Uint8Array(chunk));
        while (!signal.aborted && (controller.desiredSize ?? 1) <= 0) {
          await new Promise<void>((resolve) => {
            waiting = resolve;
          });
        }
      }
      async function run() {
        using _heartbeat = acquireHeartbeat();
        signal.throwIfAborted();
        await using input = await openMedia(path, true, { signal });
        const video = movingVideoStream(input.streams);
        if (!video) return;
        const dimensions = videoStreamDimensions(
          video.codecpar,
          options,
          await videoDimensionLimit(),
        );
        if (!dimensions) return;
        const start = options.startSeconds ?? 0;
        if (start > 0 && input.duration > 0 && start >= input.duration) {
          ready.resolve(true);
          return;
        }
        signal.throwIfAborted();
        const target = await progressiveVideoStart(input, video, start);
        const audio = input.audio();
        const filters = progressiveVideoFilters(dimensions, target, start > 0);
        using videoDecoder = await createDecoder(video, 'video', { signal });
        using videoFilter = createFilter(filters.video, 'video', { signal });
        using audioDecoder = audio
          ? await createDecoder(audio, 'audio', { signal })
          : undefined;
        using audioFilter = audio
          ? createFilter(filters.audio, 'audio', { signal })
          : undefined;
        const inputs = new Map<number, ProgressiveInputTrack>([
          [video.index, { decoder: videoDecoder, filter: videoFilter }],
        ]);
        if (audio && audioDecoder && audioFilter) {
          inputs.set(audio.index, {
            decoder: audioDecoder,
            filter: audioFilter,
          });
        }
        const frames = progressiveFrames(input.packets(), inputs, signal);
        const staged: ProgressiveFrame[] = [];
        try {
          const startup = audio
            ? await stageProgressiveFrames(
              frames,
              audio.index,
              staged,
              () =>
                progressiveAudioSurvives(path, start, filters.audio, signal),
            )
            : { withAudio: false, pending: undefined };
          signal.throwIfAborted();
          if (audio && !startup.withAudio) inputs.delete(audio.index);
          const maxKbps = options.maxBitRateKbps ?? Infinity;
          const audioKbps = startup.withAudio
            ? Math.min(128, Math.max(1, Math.floor(maxKbps / 4)))
            : 0;
          const videoKbps = Math.max(1, maxKbps - audioKbps);
          const frameRate = video.avgFrameRate.num > 0
            ? video.avgFrameRate
            : video.rFrameRate;
          using videoEncoder = await Encoder.create(FF_ENCODER_LIBX264, {
            signal,
            context: {
              threadCount: 2,
              maxBFrames: 0,
              ...(frameRate.num > 0 && frameRate.den > 0
                ? { framerate: frameRate }
                : {}),
              // Nominal frame rate guides rate control; fine timestamp ticks
              // keep closely spaced variable-rate frames distinct.
              timeBase: new Rational(1, 90_000),
              ...(Number.isFinite(videoKbps)
                ? {
                  bitRate: `${videoKbps}k`,
                  rcMaxRate: `${videoKbps}k`,
                  rcBufferSize: `${videoKbps * 2}k`,
                }
                : {}),
            },
            options: { preset: 'veryfast', tune: 'zerolatency' },
          });
          using audioEncoder = startup.withAudio
            ? await Encoder.create(FF_ENCODER_AAC, {
              signal,
              autoResample: true,
              context: { bitRate: `${audioKbps}k` },
            })
            : undefined;
          await using output = await Muxer.open({ write }, {
            format: 'mp4',
            signal,
            useAsyncWrite: false,
            options: {
              movflags: 'frag_keyframe+empty_moov+default_base_moof',
              frag_duration: 2 * AV_TIME_BASE,
            },
          });
          const tracks = new Map<number, ProgressiveOutputTrack>();
          tracks.set(video.index, {
            encoder: videoEncoder,
            index: output.addStream(videoEncoder, { inputStream: video }),
          });
          if (audio && audioEncoder) {
            tracks.set(audio.index, {
              encoder: audioEncoder,
              index: output.addStream(audioEncoder, { inputStream: audio }),
            });
          }
          started = true;
          ready.resolve(true);
          try {
            await muxProgressiveFrames(
              output,
              tracks,
              frames,
              staged,
              startup.pending,
              signal,
            );
            signal.throwIfAborted();
          } catch (error) {
            // During disposal the muxer can still attempt its trailer write.
            stop.abort(error);
            throw error;
          }
        } finally {
          for (const { frame } of staged) frame.free();
          await frames.return(undefined);
        }
      }
      const completion = run().then(() => {
        if (!cancelled) controller.close();
      }, (error) => {
        if (!options.signal?.aborted) {
          log.event('media_failed', {
            operation: 'transcodeVideo',
            phase: started ? 'stream' : 'preflight',
            path,
            error,
          });
        }
        if (!cancelled) controller.error(error);
      }).finally(() => {
        signal.removeEventListener('abort', wake);
        ready.resolve(false);
      });
      return await ready.promise
        ? { stream, contentType: 'video/mp4', completion }
        : null;
    },

    async decodePcm(path, opts = {}) {
      using _heartbeat = acquireHeartbeat();
      const originFrame = pcmOrigin(opts);
      const abort = new AbortController();
      const signal = abort.signal;
      const onAbort = () => abort.abort(opts.signal!.reason);
      const releases = createReleaseSet();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      releases.add(
        'source callbacks',
        () => opts.signal?.removeEventListener('abort', onAbort),
        -3,
      );
      if (opts.signal?.aborted) onAbort();
      const open = async () => {
        signal.throwIfAborted();
        const input = await openMedia(path, true, { signal });
        releases.add('input', () => input.close(), 2);
        signal.throwIfAborted();
        return input;
      };
      const decode = async (input: Demuxer) => {
        const decoder = await pcmDecoder(input, signal);
        releases.add('decoder', () => decoder[Symbol.dispose](), 1);
        signal.throwIfAborted();
        return decoder;
      };
      try {
        const input = await open();
        const audio = input.audio();
        if (audio === undefined) {
          await releaseOrThrow(releases, 'PCM input release failed');
          return null; // no audio track to decode
        }
        const timestampOrigin = pcmTimestamp(audio.startTime, audio.timeBase);
        const seekableOrigin = originFrame > 0n && timestampOrigin !== null &&
          audio.codecpar.sampleRate === PCM_RATE;
        if (seekableOrigin) {
          const targetPts = audio.startTime + avRescaleQ(
            originFrame,
            { num: 1, den: PCM_RATE },
            audio.timeBase,
          );
          await seekAudio(input, audio, targetPts, 'PCM seek');
          signal.throwIfAborted();
        }
        // Allocate only after successful seeking; a failed preflight owns
        // just the input, which the existing failure handler closes.
        const decoder = await decode(input);
        return ownedPcm(
          releases,
          input,
          decoder,
          {
            signal,
            stop: () =>
              abort.abort(
                new DOMException('PCM input cancelled', 'AbortError'),
              ),
            check: () => signal.throwIfAborted(),
          },
          originFrame,
          seekableOrigin
            ? {
              origin: timestampOrigin!,
              async restart() {
                await releaseOrThrow(
                  releases,
                  'PCM seek fallback release failed',
                  undefined,
                  ['decoder', 'input'],
                );
                const input = await open();
                return { input, decoder: await decode(input) };
              },
            }
            : undefined,
        );
      } catch (err) {
        log.event('media_failed', { operation: 'decodePcm', path, error: err });
        const report = await releases.release();
        for (const { error } of report.failed) {
          log.event('media_failed', {
            operation: 'decodePcm release',
            path,
            error,
          });
        }
        if (signal.aborted) {
          if (report.failed.length) {
            throw new AggregateError([
              signal.reason,
              ...report.failed.map(({ name, error }) =>
                new Error(`Release failed: ${name}`, { cause: error })
              ),
            ], 'PCM acquisition rollback failed');
          }
          throw signal.reason;
        }
        return null;
      }
    },
  };
  return endAtLibraryStop(media, [
    'fingerprint',
    'probe',
    'describeAudio',
    'captions',
  ]);
}
