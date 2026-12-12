import type {
  HatRequest,
  SpeakerListEntry,
  SpeakerPairingView,
} from './types.ts';
import { invalidField } from './errors.ts';
import { nullableWireId } from './ids.ts';

export function speakerPayload(speaker: SpeakerListEntry) {
  const { ignored, adopted, discovered } = speaker;
  const flags = {
    isIgnored: ignored === true,
    isAdopted: adopted,
    isDiscovered: discovered,
  };
  if (!('playerId' in speaker)) return { id: speaker.id, ...flags };
  const {
    ignored: _ignored,
    adopted: _adopted,
    discovered: _discovered,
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
    ...flags,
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

export function pairingPayload({ state, saved, error }: SpeakerPairingView) {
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
