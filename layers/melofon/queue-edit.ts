import type { HatRequest } from './types.ts';
import { fail, invalidField, unknownField } from './errors.ts';
import { decodeNumericId } from './ids.ts';
import { browseInteger, browseQuery } from './browse.ts';

export function queueDestination(
  value: unknown,
): 'end' | 'next' | { position: number } {
  if (value === undefined || value === 'end') return 'end';
  if (value === 'next') return 'next';
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const unknown = Object.keys(value).find((key) => key !== 'position');
    if (unknown !== undefined) {
      unknownField(unknown, 'Unknown destination field');
    }
  }
  if (
    !value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== 1 || !('position' in value) ||
    !Number.isSafeInteger(value.position) || Number(value.position) < 0
  ) {
    invalidField('where', 'Invalid queue destination');
  }
  return { position: Number(value.position) };
}

/** Mix is an add-media destination, not a queue-copy destination. */
export function addQueueDestination(value: unknown) {
  if (value && typeof value === 'object' && 'afterEntry' in value) {
    const unknown = Object.keys(value).find((key) =>
      key !== 'afterEntry' && key !== 'position'
    );
    if (unknown !== undefined) {
      unknownField(unknown, 'Unknown destination field');
    }
    if (
      'position' in value || typeof value.afterEntry !== 'string' ||
      !value.afterEntry
    ) invalidField('where', 'Invalid queue destination');
    const id = decodeNumericId(value.afterEntry);
    if (id === undefined) {
      fail(404, 'not_found', 'Queue entry not found', {
        field: 'where.afterEntry',
        entryId: value.afterEntry,
      });
    }
    return { afterEntry: id };
  }
  return value === 'mix' ? 'mix' : queueDestination(value);
}

export function entryId(raw: string): number {
  const id = decodeNumericId(raw);
  if (id === undefined) {
    fail(404, 'not_found', 'Queue entry not found');
  }
  return id;
}

export function expectedVersion(value: unknown): number | undefined {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    invalidField(
      'expectedVersion',
      'expectedVersion must be a nonnegative integer',
    );
  }
  return Number(value);
}

/** DELETE has no JSON body in the native API; condition travels in the query. */
export function deleteVersion(request: HatRequest): number | undefined {
  const params = browseQuery(request, ['expectedVersion']);
  return params.has('expectedVersion')
    ? browseInteger(params, 'expectedVersion', 0, 0)
    : undefined;
}
