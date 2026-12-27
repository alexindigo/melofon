/** Protocol-neutral start refusal; hats choose their wire status/envelope. */
export class PlaybackError extends Error {
  constructor(
    readonly code:
      | 'no_target'
      | 'target_unavailable'
      | 'playback_cancelled'
      | 'invalid_reference'
      | 'missing_reference'
      | 'episode_not_downloaded'
      | 'queue_limit'
      | 'queue_conflict'
      | 'missing_add_anchor'
      | 'missing_entry',
    message: string,
  ) {
    super(message);
    this.name = 'PlaybackError';
  }
}

export class QueueAddAnchorError extends PlaybackError {
  constructor(readonly anchorEntryId: number) {
    super('missing_add_anchor', 'Queue entry not found');
  }
}

export class QueueLimitError extends PlaybackError {
  constructor(readonly limit: number) {
    super('queue_limit', `Queue limit is ${limit} entries`);
  }
}

export class QueueConflictError extends PlaybackError {
  constructor(
    readonly version: number,
    readonly currentEntryId?: number | null,
    versionChanged = true,
  ) {
    super(
      'queue_conflict',
      versionChanged
        ? 'Queue version has changed'
        : 'Current queue entry has changed',
    );
  }
}
