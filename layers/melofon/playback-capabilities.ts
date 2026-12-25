import { fail, invalidField, unknownField } from './errors.ts';
import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import type { PlaybackCapabilities } from './types.ts';

const bitsPerKbps = 1000;
const comparisons = {
  equals: 'Equals',
  notEquals: 'NotEquals',
  lessThanEqual: 'LessThanEqual',
  greaterThanEqual: 'GreaterThanEqual',
} as const;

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
  const { name, comparison, values, isRequired, ...rest } = value;
  if (Object.hasOwn(rest, 'required')) unknownField('required');
  if (name === 'audioBitrate') invalidField('name', 'Invalid limitation');
  if (
    typeof comparison !== 'string' || !Object.hasOwn(comparisons, comparison)
  ) {
    invalidField('comparison', 'Invalid comparison');
  }
  const isBitrate = name === 'audioBitrateKbps';
  return {
    ...rest,
    name: isBitrate ? 'audioBitrate' : name,
    comparison: comparisons[comparison as keyof typeof comparisons],
    values: isBitrate && Array.isArray(values)
      ? values.map(bitrateLimitationInBits)
      : values,
    required: isRequired,
  };
}

function bitrateLimitationInBits(value: unknown): string {
  if (typeof value !== 'string') invalidField('values', 'Expected a string');
  return String(bitrateInBits(Number(value), 'values'));
}

function coreCodecProfile(value: unknown): unknown {
  if (!isObject(value)) return value;
  if (value.type !== 'audioCodec') {
    invalidField('type', 'Invalid codec profile type');
  }
  return {
    ...value,
    type: 'AudioCodec',
    limitations: Array.isArray(value.limitations)
      ? value.limitations.map(coreLimitation)
      : value.limitations,
  };
}

function assertNativeProtocol(value: unknown) {
  if (value !== 'http' && value !== 'hls') {
    invalidField('protocol', 'Invalid protocol');
  }
}

function assertNativeProtocols(
  { directPlayProfiles, transcodingProfiles }: Record<string, unknown>,
) {
  if (Array.isArray(directPlayProfiles)) {
    for (const profile of directPlayProfiles) {
      if (isObject(profile) && Array.isArray(profile.protocols)) {
        profile.protocols.forEach(assertNativeProtocol);
      }
    }
  }
  if (Array.isArray(transcodingProfiles)) {
    for (const profile of transcodingProfiles) {
      if (isObject(profile)) assertNativeProtocol(profile.protocol);
    }
  }
}

/** Translate native units and enums; leave the rest of validation to the core. */
export function capabilitiesInput(value: unknown, maxBytes: number): unknown {
  if (new TextEncoder().encode(JSON.stringify(value)).length > maxBytes) {
    fail(413, 'too_large', 'Playback capabilities are too large');
  }
  if (!isObject(value)) return value;
  assertNativeProtocols(value);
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

const nativeComparisons = {
  Equals: 'equals',
  NotEquals: 'notEquals',
  LessThanEqual: 'lessThanEqual',
  GreaterThanEqual: 'greaterThanEqual',
} as const;

type CodecProfile = NonNullable<PlaybackCapabilities['codecProfiles']>[number];
type Limitation = NonNullable<CodecProfile['limitations']>[number];

function nativeLimitation(
  { name, comparison, values, required }: Limitation,
): Sent<wire.CodecLimitation> {
  const isBitrate = name === 'audioBitrate';
  return {
    name: isBitrate ? 'audioBitrateKbps' : name,
    comparison: nativeComparisons[comparison],
    values: isBitrate ? values.map(bitrateLimitationInKbps) : values,
    isRequired: required,
  };
}

function bitrateLimitationInKbps(value: string): string {
  return String(Number(value) / bitsPerKbps);
}

function nativeCodecProfile(
  { limitations, ...profile }: CodecProfile,
): Sent<wire.CodecProfile> {
  return {
    ...profile,
    type: 'audioCodec',
    limitations: limitations?.map(nativeLimitation) ?? [],
  };
}

export function capabilitiesPayload(
  value: PlaybackCapabilities,
): Sent<wire.PlaybackCapabilities>;
export function capabilitiesPayload(
  value: PlaybackCapabilities | null,
): Sent<wire.PlaybackCapabilities> | null;
export function capabilitiesPayload(
  value: PlaybackCapabilities | null,
): Sent<wire.PlaybackCapabilities> | null {
  if (value === null) return null;
  const {
    maxAudioBitrate,
    maxTranscodingAudioBitrate,
    directPlayProfiles,
    transcodingProfiles,
    codecProfiles,
    ...rest
  } = value;
  return {
    ...rest,
    maxAudioBitrateKbps: maxAudioBitrate === undefined
      ? null
      : maxAudioBitrate / bitsPerKbps,
    maxTranscodingAudioBitrateKbps: maxTranscodingAudioBitrate === undefined
      ? null
      : maxTranscodingAudioBitrate / bitsPerKbps,
    directPlayProfiles: directPlayProfiles?.map(withChannelLimit) ?? [],
    transcodingProfiles: transcodingProfiles?.map(withChannelLimit) ?? [],
    codecProfiles: codecProfiles?.map(nativeCodecProfile) ?? [],
  };
}

function withChannelLimit<T extends { maxAudioChannels?: number }>(profile: T) {
  return { ...profile, maxAudioChannels: profile.maxAudioChannels ?? null };
}
