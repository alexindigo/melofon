import type { HatRequest, SpeakerListEntry } from './types.ts';
import { invalidField } from './errors.ts';
import { nullableWireId } from './ids.ts';

export function speakerPayload(speaker: SpeakerListEntry) {
  if (!('playerId' in speaker)) return speaker;
  const { preparation, ...state } = speaker.state;
  const { expiresAt, ...rest } = preparation;
  return {
    ...speaker,
    playerId: nullableWireId(speaker.playerId),
    state: { ...state, preparation: { ...rest, expiresAtMs: expiresAt } },
  };
}

export function speakerOptions(request: HatRequest) {
  const raw = new URL(request._raw.url).searchParams.get('includeIgnored');
  if (raw !== null && raw !== 'true' && raw !== 'false') {
    invalidField('includeIgnored', 'Invalid includeIgnored');
  }
  return { includeIgnored: raw === 'true' };
}
