import type { HatRequest, SpeakerListEntry } from './types.ts';
import { invalidField } from './errors.ts';
import { nullableWireId } from './ids.ts';

export function speakerPayload(speaker: SpeakerListEntry) {
  return 'playerId' in speaker
    ? { ...speaker, playerId: nullableWireId(speaker.playerId) }
    : speaker;
}

export function speakerOptions(request: HatRequest) {
  const raw = new URL(request._raw.url).searchParams.get('includeIgnored');
  if (raw !== null && raw !== 'true' && raw !== 'false') {
    invalidField('includeIgnored', 'Invalid includeIgnored');
  }
  return { includeIgnored: raw === 'true' };
}
