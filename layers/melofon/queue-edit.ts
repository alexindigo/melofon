import type { HatRequest } from './types.ts';
import { fail, invalidField, unknownField } from './errors.ts';
import { decodeNumericId } from './ids.ts';
import { browseQuery } from './browse.ts';
import { queryExpectedVersion } from './write-version.ts';
export { expectedVersion } from './write-version.ts';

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

/** DELETE has no JSON body in the native API; conditions travel in the query,
 * where the word null stands for no current entry. */
export function deletePreconditions(request: HatRequest) {
  const name = 'expectedCurrentEntryId';
  const params = browseQuery(request, ['expectedVersion', name]);
  const observed = params.get(name);
  const current = observed === 'null' ? null : decodeNumericId(observed);
  if (observed !== null && current === undefined) {
    invalidField(name, `${name} must be a queue entry ID or null`);
  }
  return {
    expectedVersion: queryExpectedVersion(params),
    expectedCurrentEntryId: current,
  };
}
