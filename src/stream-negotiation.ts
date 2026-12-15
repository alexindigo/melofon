// Profile matching over plain media facts. Native codec ownership stays in media;
// the OpenSubsonic plugin alone validates/encodes its wire payload.
import type { AudioDetails, AudioProfile } from './media.ts';
import type { StreamDecision } from './stream.ts';

export interface Limitation {
  name: string;
  comparison: string;
  values: string[];
  required: boolean;
}
export interface ClientCapabilities {
  name: string;
  platform: string;
  maxAudioBitrate?: number;
  maxTranscodingAudioBitrate?: number;
  directPlayProfiles?: {
    containers: string[];
    audioCodecs: string[];
    protocols: string[];
    maxAudioChannels?: number;
  }[];
  transcodingProfiles?: {
    container: string;
    audioCodec: string;
    protocol: string;
    maxAudioChannels?: number;
  }[];
  codecProfiles?: { type: string; name: string; limitations?: Limitation[] }[];
}
export interface Negotiation {
  canDirectPlay: boolean;
  canTranscode: boolean;
  transcodeReason: string[];
  errorReason: string;
  sourceStream: AudioDetails;
  transcodeStream?: AudioDetails;
  selection?: StreamDecision;
}
export type MediaIntent = 'audio' | 'video';
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const codec = (s: string) =>
  s.toLowerCase() === 'ogg' ? 'vorbis' : s.toLowerCase();
const matches = (value: string, choices: string[]) =>
  !choices.length || choices.some((v) => same(v, value));
const cap = (n?: number) => n !== undefined && n > 0 ? n : Infinity;

function satisfies(
  value: string | number | undefined,
  lim: Limitation,
): boolean {
  if (value === undefined) return false;
  const equal = (v: string) =>
    typeof value === 'number' ? Number(v) === value : same(v, value);
  switch (lim.comparison) {
    case 'Equals':
      return lim.values.some(equal);
    case 'NotEquals':
      return !lim.values.some(equal);
    case 'LessThanEqual':
      return typeof value === 'string' || value <= Number(lim.values[0]);
    case 'GreaterThanEqual':
      return typeof value === 'string' || value >= Number(lim.values[0]);
    default:
      return false;
  }
}
const limits = (info: ClientCapabilities, target: string) =>
  (info.codecProfiles ?? []).filter((p) => codec(p.name) === codec(target))
    .flatMap((p) => p.limitations ?? []);

// LAME's MPEG Layer III CBR rates in bits per second.
const MPEG_1_MP3_BITRATES = [
  32000,
  40000,
  48000,
  56000,
  64000,
  80000,
  96000,
  112000,
  128000,
  160000,
  192000,
  224000,
  256000,
  320000,
];
const MPEG_2_MP3_BITRATES = [
  8000,
  16000,
  24000,
  32000,
  40000,
  48000,
  56000,
  64000,
  80000,
  96000,
  112000,
  128000,
  144000,
  160000,
];

function acceptsNumericLimitations(
  value: number,
  current: number,
  limitations: Limitation[],
): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= current &&
    limitations.every((lim) => satisfies(value, lim));
}

function fitNumericLimitations(
  current: number,
  limitations: Limitation[],
  supported?: number[] | null,
): number | undefined {
  const domain = supported?.length ? supported : undefined;
  const accepts = (value: number) =>
    (!domain || domain.includes(value)) &&
    acceptsNumericLimitations(value, current, limitations);
  if (accepts(current)) return current;

  // Finite encoder domains are authoritative. Otherwise the greatest allowed
  // integer is the current value, a bound/equality, or just below an exclusion.
  // Include every exclusion's predecessor so consecutive exclusions need no
  // arbitrary search budget. Filter every candidate against the whole set.
  const candidates = domain ?? [
    Math.floor(current),
    ...limitations.flatMap((lim) =>
      lim.values.flatMap((value) => {
        const n = Number(value);
        return lim.comparison === 'NotEquals'
          ? [n, Math.ceil(n) - 1]
          : [n, Math.floor(n)];
      })
    ),
  ];
  let best: number | undefined;
  for (const candidate of candidates) {
    if (accepts(candidate) && (best === undefined || candidate > best)) {
      best = candidate;
    }
  }
  return best;
}

function fitTarget(
  target: AudioDetails,
  limitations: Limitation[],
  profile: AudioProfile,
): AudioDetails | undefined {
  const {
    audioChannels: channels,
    audioSamplerate: preferredRate,
    audioBitrate: bitrateCap,
  } = target;
  if (
    channels === undefined || preferredRate === undefined ||
    bitrateCap === undefined
  ) return undefined;
  const audioChannels = fitNumericLimitations(
    channels,
    limitations.filter((lim) => lim.name === 'audioChannels'),
    profile.channelCounts,
  );
  if (audioChannels === undefined) return undefined;
  const rateLimits = limitations.filter((lim) =>
    lim.name === 'audioSamplerate'
  );
  const bitrateLimits = limitations.filter((lim) =>
    lim.name === 'audioBitrate'
  );
  const mp3 = profile.format === 'mp3';
  // Keep the existing downward preference from the nearest encoder rate.
  // MP3 can require a lower MPEG frame rate to reach a compatible bitrate.
  const rates = mp3 && profile.sampleRates?.length
    ? profile.sampleRates.filter((rate) =>
      acceptsNumericLimitations(rate, preferredRate, rateLimits)
    ).sort((a, b) => b - a)
    : [fitNumericLimitations(preferredRate, rateLimits, profile.sampleRates)];
  for (const audioSamplerate of rates) {
    if (audioSamplerate === undefined) continue;
    const audioBitrate = fitNumericLimitations(
      bitrateCap,
      bitrateLimits,
      mp3
        ? (audioSamplerate <= 24000 ? MPEG_2_MP3_BITRATES : MPEG_1_MP3_BITRATES)
        : undefined,
    );
    if (audioBitrate === undefined) continue;
    const fitted = { ...target, audioChannels, audioSamplerate, audioBitrate };
    // Transcodes must satisfy even optional limitations and nonnumeric facts.
    if (
      limitations.every((lim) =>
        satisfies(fitted[lim.name as keyof AudioDetails], lim)
      )
    ) return fitted;
  }
  return undefined;
}

export function negotiate(
  source: AudioDetails,
  info: ClientCapabilities,
  profiles: AudioProfile[],
  media: { intent: MediaIntent; hasVideo: boolean },
): Negotiation {
  const result: Negotiation = {
    canDirectPlay: false,
    canTranscode: false,
    transcodeReason: [],
    errorReason: '',
    sourceStream: source,
  };
  if (media.intent === 'video' && !media.hasVideo) {
    return { ...result, errorReason: 'source has no video' };
  }
  for (const profile of info.directPlayProfiles ?? []) {
    const reason = media.intent === 'audio' && media.hasVideo
      ? 'audio-only delivery required'
      : !matches('http', profile.protocols)
      ? 'protocol not supported'
      : !matches(source.container, profile.containers)
      ? 'container not supported'
      : !matches(codec(source.codec), profile.audioCodecs.map(codec))
      ? 'audio codec not supported'
      : source.audioBitrate !== undefined &&
          source.audioBitrate > cap(info.maxAudioBitrate)
      ? 'audio bitrate not supported'
      : source.audioChannels !== undefined &&
          source.audioChannels > cap(profile.maxAudioChannels)
      ? 'audio channels not supported'
      : limits(info, source.codec).find((lim) =>
          lim.required &&
          !satisfies(source[lim.name as keyof AudioDetails], lim)
        )
      ? 'codec limitation not supported'
      : '';
    if (!reason) {
      return {
        ...result,
        canDirectPlay: true,
        selection: { kind: 'direct', intent: media.intent },
        transcodeReason: [],
      };
    }
    result.transcodeReason.push(reason);
  }
  // The available profiles encode audio only. Never satisfy video intent by
  // silently discarding video; explicit original video can still play direct.
  if (media.intent === 'video') {
    return {
      ...result,
      errorReason: 'no compatible video playback profile found',
    };
  }
  for (const requested of info.transcodingProfiles ?? []) {
    if (!same(requested.protocol, 'http')) continue;
    const profile = profiles.find((p) =>
      same(p.container, requested.container) &&
      codec(p.codec) === codec(requested.audioCodec)
    );
    if (!profile || !source.audioSamplerate || !source.audioChannels) continue;
    const rates = profile.sampleRates;
    const sampleRate = rates?.length
      ? [...rates].sort((a, b) =>
        Math.abs(a - source.audioSamplerate!) -
        Math.abs(b - source.audioSamplerate!)
      )[0]
      : source.audioSamplerate;
    const maxChannels = Math.min(
      source.audioChannels,
      cap(requested.maxAudioChannels),
    );
    const channels = profile.channelCounts?.length
      ? Math.max(...profile.channelCounts.filter((c) => c <= maxChannels))
      : maxChannels;
    if (!(channels > 0)) continue;
    const target = fitTarget(
      {
        protocol: 'http',
        container: profile.container,
        codec: profile.codec,
        audioChannels: channels,
        audioSamplerate: sampleRate,
        audioBitrate: Math.min(
          profile.bitRateKbps * 1000,
          cap(info.maxAudioBitrate),
          cap(info.maxTranscodingAudioBitrate),
        ),
      },
      limits(info, profile.codec),
      profile,
    );
    if (!target) continue;
    return {
      ...result,
      canTranscode: true,
      transcodeStream: target,
      selection: {
        kind: 'transcode',
        format: profile.format,
        bitRateKbps: target.audioBitrate! / 1000,
        sampleRate: target.audioSamplerate,
        channels: target.audioChannels,
      },
    };
  }
  return { ...result, errorReason: 'no compatible playback profile found' };
}
