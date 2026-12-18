import type { HatRequest } from './types.ts';
import { invalidField } from './errors.ts';
import { queryFields } from './input.ts';

export function streamOptions(request: HatRequest) {
  return parseStreamOptions(new URL(request._raw.url).searchParams);
}

export function id3v23Option(params: URLSearchParams): boolean {
  const id3 = params.get('id3');
  if (id3 !== null && id3 !== 'v2.3') invalidField('id3', 'Expected v2.3');
  return id3 === 'v2.3';
}

/** Convert the native millisecond seek to the core's whole seconds. */
export function parseStreamOptions(query: URLSearchParams) {
  const params = queryFields(query, [
    'format',
    'maxBitRateKbps',
    'startMs',
    'id3',
  ]);
  const format = params.get('format') ?? undefined;
  if (format !== undefined && !['mp3', 'aac', 'opus', 'ogg'].includes(format)) {
    invalidField('format', 'Invalid format');
  }
  const id3v23 = id3v23Option(params);
  const integer = (key: string, min: number, max: number) => {
    const raw = params.get(key);
    if (raw === null) return undefined;
    const value = Number(raw);
    if (
      !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min ||
      value > max
    ) {
      invalidField(key, `Invalid ${key}`);
    }
    return value;
  };
  const startMs = integer('startMs', 0, Number.MAX_SAFE_INTEGER);
  return {
    format,
    maxBitRateKbps: integer('maxBitRateKbps', 1, 9007199254740),
    timeOffset: startMs === undefined ? undefined : Math.floor(startMs / 1000),
    id3v23,
  };
}
