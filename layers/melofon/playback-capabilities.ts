import { fail, invalidField, unknownField } from './errors.ts';
import type { PlaybackCapabilities } from './types.ts';

const bitsPerKbps = 1000;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bitrateInBits(value: unknown, field: string): number {
  if (
    typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 ||
    !Number.isSafeInteger(value * bitsPerKbps)
  ) invalidField(field, 'Expected a positive integer bitrate in kbps');
  return value * bitsPerKbps;
}

function coreLimitation(value: unknown): unknown {
  if (!isObject(value)) return value;
  if (value.name === 'audioBitrate') invalidField('name', 'Invalid limitation');
  if (value.name !== 'audioBitrateKbps') return value;
  return {
    ...value,
    name: 'audioBitrate',
    values: Array.isArray(value.values)
      ? value.values.map(bitrateLimitationInBits)
      : value.values,
  };
}

function bitrateLimitationInBits(value: unknown): string {
  if (typeof value !== 'string') invalidField('values', 'Expected a string');
  return String(bitrateInBits(Number(value), 'values'));
}

function coreCodecProfile(value: unknown): unknown {
  return isObject(value) && Array.isArray(value.limitations)
    ? { ...value, limitations: value.limitations.map(coreLimitation) }
    : value;
}

/** Translate only native bitrate fields; leave other validation to the core. */
export function capabilitiesInput(value: unknown, maxBytes: number): unknown {
  if (new TextEncoder().encode(JSON.stringify(value)).length > maxBytes) {
    fail(413, 'too_large', 'Playback capabilities are too large');
  }
  if (!isObject(value)) return value;
  if (Object.hasOwn(value, 'maxAudioBitrate')) unknownField('maxAudioBitrate');
  if (Object.hasOwn(value, 'maxTranscodingAudioBitrate')) {
    unknownField('maxTranscodingAudioBitrate');
  }
  const { maxAudioBitrateKbps, maxTranscodingAudioBitrateKbps, ...result } =
    value;
  if (maxAudioBitrateKbps !== undefined) {
    result.maxAudioBitrate = bitrateInBits(
      maxAudioBitrateKbps,
      'maxAudioBitrateKbps',
    );
  }
  if (maxTranscodingAudioBitrateKbps !== undefined) {
    result.maxTranscodingAudioBitrate = bitrateInBits(
      maxTranscodingAudioBitrateKbps,
      'maxTranscodingAudioBitrateKbps',
    );
  }
  if (Array.isArray(result.codecProfiles)) {
    result.codecProfiles = result.codecProfiles.map(coreCodecProfile);
  }
  return result;
}

type CodecProfile = NonNullable<PlaybackCapabilities['codecProfiles']>[number];
type Limitation = NonNullable<CodecProfile['limitations']>[number];

function nativeLimitation(limitation: Limitation): Limitation {
  return limitation.name === 'audioBitrate'
    ? {
      ...limitation,
      name: 'audioBitrateKbps',
      values: limitation.values.map(bitrateLimitationInKbps),
    }
    : limitation;
}

function bitrateLimitationInKbps(value: string): string {
  return String(Number(value) / bitsPerKbps);
}

function nativeCodecProfile(profile: CodecProfile): CodecProfile {
  return profile.limitations === undefined
    ? profile
    : { ...profile, limitations: profile.limitations.map(nativeLimitation) };
}

export function capabilitiesPayload(value: PlaybackCapabilities | null) {
  if (value === null) return null;
  const {
    maxAudioBitrate,
    maxTranscodingAudioBitrate,
    codecProfiles,
    ...rest
  } = value;
  return {
    ...rest,
    ...(maxAudioBitrate === undefined
      ? {}
      : { maxAudioBitrateKbps: maxAudioBitrate / bitsPerKbps }),
    ...(maxTranscodingAudioBitrate === undefined ? {} : {
      maxTranscodingAudioBitrateKbps: maxTranscodingAudioBitrate / bitsPerKbps,
    }),
    ...(codecProfiles === undefined
      ? {}
      : { codecProfiles: codecProfiles.map(nativeCodecProfile) }),
  };
}
