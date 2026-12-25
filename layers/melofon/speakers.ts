import type {
  HatRequest,
  SpeakerListEntry,
  SpeakerPairingView,
  SpeakerView,
} from './types.ts';
import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import { invalidField } from './errors.ts';
import { nullableWireId } from './ids.ts';

export function speakerPayload(speaker: SpeakerView): Sent<wire.Speaker>;
export function speakerPayload(
  speaker: SpeakerListEntry,
): Sent<wire.SpeakerEntry>;
export function speakerPayload(
  speaker: SpeakerListEntry,
): Sent<wire.SpeakerEntry> {
  if (!('playerId' in speaker)) {
    return {
      id: speaker.id,
      isIgnored: speaker.ignored,
      isAdopted: speaker.adopted,
      isDiscovered: speaker.discovered,
    };
  }
  const {
    ignored,
    adopted,
    discovered,
    selected,
    linked,
    playerId,
    protocol,
    address,
    port,
    model,
    connectionStrategy,
    abilities,
    state,
    ...restSpeaker
  } = speaker;
  const { preparation, authentication, pairing, error, ...restState } = state;
  const { expiresAt, source, error: preparationError, ...rest } = preparation;
  return {
    ...restSpeaker,
    isIgnored: ignored === true,
    isAdopted: adopted,
    isDiscovered: discovered,
    protocol: protocol === 'AirPlay' ? 'airplay' : protocol,
    address: address ?? null,
    port: port ?? null,
    model: model ?? null,
    isSelected: selected,
    isLinked: linked,
    playerId: nullableWireId(playerId),
    abilities: abilities === null ? null : {
      isVolumeSupported: abilities.volume,
      isSeekSupported: abilities.seek,
      isPinSupported: abilities.pin,
      isPasswordSupported: abilities.password,
      formats: abilities.formats,
    },
    state: {
      ...restState,
      error: error ?? null,
      preparation: {
        ...rest,
        source: source ?? null,
        expiresAtMs: expiresAt ?? null,
        error: preparationError ?? null,
      },
    },
    airplay: protocol === 'AirPlay'
      ? {
        connectionStrategy,
        authentication: authentication === 'password_required'
          ? 'passwordRequired'
          : authentication === 'pin_required'
          ? 'pinRequired'
          : 'none',
        pairing: pairing === undefined ? null : pairingPayload(pairing),
      }
      : null,
  };
}

export function pairingPayload(
  { state, saved, error }: SpeakerPairingView,
): Sent<wire.SpeakerPairing> {
  return {
    state: state === 'awaiting_pin' ? 'awaitingPin' : state,
    isSaved: saved,
    error: error ?? null,
  };
}

export function speakerRegistrationInput(body: Record<string, unknown>) {
  const { protocol } = body;
  if (protocol === 'airplay') return { ...body, protocol: 'AirPlay' };
  if (
    typeof protocol === 'string' && protocol.trim().toLowerCase() === 'airplay'
  ) {
    invalidField('protocol', 'Expected airplay');
  }
  return body;
}

export function speakerOptions(request: HatRequest) {
  const raw = new URL(request._raw.url).searchParams.get('includeIgnored');
  if (raw !== null && raw !== 'true' && raw !== 'false') {
    invalidField('includeIgnored', 'Invalid includeIgnored');
  }
  return { includeIgnored: raw === 'true' };
}
