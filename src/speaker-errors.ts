export class SpeakerError extends Error {
  override name = 'SpeakerError';
  constructor(
    public code:
      | 'not_found'
      | 'invalid_field'
      | 'unknown_field'
      | 'unsupported_protocol'
      | 'not_adopted'
      | 'already_adopted'
      | 'speaker_in_use'
      | 'speaker_busy'
      | 'pairing_required'
      | 'pairing_unavailable'
      | 'persistence_failed',
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

export class SpeakerOwnerConflictError extends Error {
  override name = 'SpeakerOwnerConflictError';
  readonly code = 'speaker_owner_conflict';

  constructor(readonly owner: number | null) {
    super('Speaker owner has changed');
  }
}

export class PairingCompletedError extends Error {
  override name = 'PairingCompletedError';
  readonly code = 'pairing_completed';

  constructor() {
    super('Pairing finished before it could be cancelled');
  }
}
