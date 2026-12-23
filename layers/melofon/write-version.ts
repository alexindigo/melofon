import { browseInteger } from './browse.ts';
import { invalidField } from './errors.ts';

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

/** DELETE has no JSON body; read the condition from validated query params. */
export function queryExpectedVersion(
  params: URLSearchParams,
): number | undefined {
  return params.has('expectedVersion')
    ? browseInteger(params, 'expectedVersion', 0, 0)
    : undefined;
}
