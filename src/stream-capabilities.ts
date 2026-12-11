// Shared declaration policy. Hats only transport the document; negotiation
// decides whether declared profiles can play a particular source.
import type { ClientCapabilities } from './stream-negotiation.ts';

export class CapabilityError extends Error {
  constructor(
    public readonly code: 'invalid_value' | 'too_large',
    readonly unknownField?: string,
    readonly field?: string,
  ) {
    super(
      code === 'too_large'
        ? 'Playback capabilities are too large'
        : 'Invalid playback capabilities',
    );
    this.name = 'CapabilityError';
  }
}

function invalid(field?: string): never {
  throw new CapabilityError('invalid_value', undefined, field);
}
function object(
  value: unknown,
  keys: string[],
  field?: string,
): Record<string, unknown> {
  if (
    value === null || typeof value !== 'object' || Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) invalid(field);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) {
    throw new CapabilityError('invalid_value', unknown);
  }
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) invalid(field);
  return value.trim();
}
function token(value: unknown, field: string): string {
  const result = text(value, field).toLowerCase();
  if (!/^[a-z0-9][a-z0-9._+-]*$/.test(result)) invalid(field);
  return result;
}
function integer(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) invalid(field);
  return value as number;
}
function protocol(value: unknown, field: string): string {
  const result = token(value, field);
  if (!['http', 'hls'].includes(result)) invalid(field);
  return result;
}
function array<T>(
  value: unknown,
  field: string,
  parse: (value: unknown, field: string) => T,
): T[] {
  if (!Array.isArray(value)) invalid(field);
  return value.map((item) => parse(item, field));
}
function strings(value: unknown, field: string, parse = token): string[] {
  return [...new Set(array(value, field, parse))];
}
function channels(row: Record<string, unknown>) {
  return row.maxAudioChannels === undefined
    ? {}
    : { maxAudioChannels: integer(row.maxAudioChannels, 'maxAudioChannels') };
}

export function normalizeCapabilities(
  value: unknown,
  maxBytes: number,
): ClientCapabilities {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    invalid();
  }
  if (json === undefined) invalid();
  if (new TextEncoder().encode(json).length > maxBytes) {
    throw new CapabilityError('too_large');
  }
  const row = object(value, [
    'name',
    'platform',
    'maxAudioBitrate',
    'maxTranscodingAudioBitrate',
    'directPlayProfiles',
    'transcodingProfiles',
    'codecProfiles',
  ]);
  const result: ClientCapabilities = {
    name: text(row.name, 'name'),
    platform: text(row.platform, 'platform'),
    ...(row.maxAudioBitrate === undefined
      ? {}
      : { maxAudioBitrate: integer(row.maxAudioBitrate, 'maxAudioBitrate') }),
    ...(row.maxTranscodingAudioBitrate === undefined ? {} : {
      maxTranscodingAudioBitrate: integer(
        row.maxTranscodingAudioBitrate,
        'maxTranscodingAudioBitrate',
      ),
    }),
    directPlayProfiles: array(
      row.directPlayProfiles === undefined ? [] : row.directPlayProfiles,
      'directPlayProfiles',
      (value, field) => {
        const p = object(value, [
          'containers',
          'audioCodecs',
          'protocols',
          'maxAudioChannels',
        ], field);
        return {
          containers: strings(p.containers, 'containers'),
          audioCodecs: strings(p.audioCodecs, 'audioCodecs'),
          protocols: strings(p.protocols, 'protocols', protocol),
          ...channels(p),
        };
      },
    ),
    transcodingProfiles: array(
      row.transcodingProfiles === undefined ? [] : row.transcodingProfiles,
      'transcodingProfiles',
      (value, field) => {
        const p = object(value, [
          'container',
          'audioCodec',
          'protocol',
          'maxAudioChannels',
        ], field);
        return {
          container: token(p.container, 'container'),
          audioCodec: token(p.audioCodec, 'audioCodec'),
          protocol: protocol(p.protocol, 'protocol'),
          ...channels(p),
        };
      },
    ),
    codecProfiles: array(
      row.codecProfiles === undefined ? [] : row.codecProfiles,
      'codecProfiles',
      (value, field) => {
        const p = object(value, ['type', 'name', 'limitations'], field);
        if (p.type !== 'AudioCodec') invalid('type');
        return {
          type: 'AudioCodec',
          name: token(p.name, 'name'),
          limitations: array(
            p.limitations === undefined ? [] : p.limitations,
            'limitations',
            (value, field) => {
              const lim = object(value, [
                'name',
                'comparison',
                'values',
                'required',
              ], field);
              if (
                typeof lim.name !== 'string' ||
                ![
                  'audioChannels',
                  'audioBitrate',
                  'audioProfile',
                  'audioSamplerate',
                  'audioBitdepth',
                ].includes(lim.name)
              ) invalid('name');
              if (
                typeof lim.comparison !== 'string' ||
                !['Equals', 'NotEquals', 'LessThanEqual', 'GreaterThanEqual']
                  .includes(lim.comparison)
              ) invalid('comparison');
              if (typeof lim.required !== 'boolean') invalid('required');
              if (
                lim.name === 'audioProfile' &&
                !['Equals', 'NotEquals'].includes(lim.comparison)
              ) invalid('comparison');
              const values = strings(lim.values, 'values', (value, field) => {
                if (lim.name === 'audioProfile') return token(value, field);
                const number = Number(text(value, field));
                return String(integer(number, field));
              });
              if (!values.length) invalid('values');
              return {
                name: lim.name,
                comparison: lim.comparison,
                values,
                required: lim.required,
              };
            },
          ),
        };
      },
    ),
  };
  if (new TextEncoder().encode(JSON.stringify(result)).length > maxBytes) {
    throw new CapabilityError('too_large');
  }
  return result;
}
