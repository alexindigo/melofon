export type CleanupTextField =
  | 'title'
  | 'artists'
  | 'album'
  | 'albumArtists'
  | 'genre'
  | 'trackNumber';
export type CleanupTextValue = string[] | null;
export type CleanupTextTags = Record<CleanupTextField, CleanupTextValue>;
export type CleanupReason =
  | 'transport_characters'
  | 'title_cleanup'
  | 'filename'
  | 'youtube_category'
  | 'encoding_roundtrip';
export type CleanupFieldFix = {
  before: CleanupTextValue;
  after: CleanupTextValue;
  reason: CleanupReason;
};
export type CleanupFields = Partial<Record<CleanupTextField, CleanupFieldFix>>;
export type CleanupSong = {
  ref: string;
  fileName: string;
  tags: CleanupTextTags;
};
export type CleanupSuggestionsRequest = { songs: CleanupSong[] };
export type CleanupSuggestionsResponse = {
  suggestions: { ref: string; fields: CleanupFields }[];
  ruleVersion: number;
};
/** Sent as unpadded base64url JSON in the `Melofon-Cleanup` header. */
export type CleanupFileChanges = {
  before: Partial<CleanupTextTags>;
  after: Partial<CleanupTextTags>;
};
export type CleanupFileResponseHeaders = {
  'Content-Type': 'application/octet-stream';
  'Content-Length': string;
  'Content-Digest': string;
  'Melofon-Cleanup-Audio-Unchanged': 'true';
  'Cache-Control': 'private, no-store';
};
/** `details.reason` of a `cleanup_refused` error. */
export type CleanupRefusalReason =
  | 'before_mismatch'
  | 'no_audio_fingerprint'
  | 'writer_refused';
