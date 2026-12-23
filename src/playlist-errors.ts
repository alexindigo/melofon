/** Protocol-neutral refusal; the native hat maps it to the wire contract. */
export class PlaylistConflictError extends Error {
  readonly code = 'playlist_conflict';

  constructor(readonly version: number) {
    super('Playlist version has changed');
    this.name = 'PlaylistConflictError';
  }
}
