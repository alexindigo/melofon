import type { HatRequest } from './types.ts';
import { invalidField } from './errors.ts';

export function speakerOptions(request: HatRequest) {
  const raw = new URL(request._raw.url).searchParams.get('includeIgnored');
  if (raw !== null && raw !== 'true' && raw !== 'false') {
    invalidField('includeIgnored', 'Invalid includeIgnored');
  }
  return { includeIgnored: raw === 'true' };
}
