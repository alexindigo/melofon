import type { HatRequest } from './types.ts';
import { invalidField } from './errors.ts';
import { queryFields } from './input.ts';

/** Wire units are seconds and kbps, not the declaration's bits/s. */
export function streamOptions(request: HatRequest) {
  const params = queryFields(new URL(request._raw.url).searchParams, [
    'format',
    'maxBitRate',
    'offset',
  ]);
  const format = params.get('format') ?? undefined;
  if (format !== undefined && !['mp3', 'aac', 'opus', 'ogg'].includes(format)) {
    invalidField('format', 'Invalid format');
  }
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
  return {
    format,
    maxBitRateKbps: integer('maxBitRate', 1, 9007199254740),
    timeOffset: integer('offset', 0, 9007199254740),
  };
}
