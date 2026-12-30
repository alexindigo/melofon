import { HttpError } from '@pathfinder/pathfinder';
import type { ApiErrorBody } from '#protocol/types.ts';
import { nullableWireId } from './ids.ts';

const statuses = {
  invalid_field: 400,
  unknown_field: 400,
  not_json: 400,
  invalid_name: 400,
  same_player: 400,
  invalid_reference: 400,
  invalid_image: 400,
  unsupported_protocol: 400,
  pairing_unavailable: 400,
  password_too_short: 400,
  host_not_requested: 400,
  path_not_absolute: 400,
  path_not_found: 400,
  path_not_directory: 400,
  path_unreadable: 400,
  path_overlaps: 400,
  path_duplicate: 400,
  path_in_data_dir: 400,
  path_outside_library: 400,
  upload_incomplete: 400,
  unknown_preference: 400,
  unauthenticated: 401,
  invalid_credentials: 401,
  forbidden: 403,
  origin: 403,
  sharing_disabled: 403,
  wrong_password: 403,
  not_found: 404,
  missing_reference: 404,
  missing_entry: 404,
  unknown_setting: 404,
  method_not_allowed: 405,
  name_conflict: 409,
  last_admin: 409,
  last_player: 409,
  default_player: 409,
  queue_limit: 409,
  queue_conflict: 409,
  playlist_conflict: 409,
  revision_conflict: 409,
  no_target: 409,
  target_unavailable: 409,
  playback_cancelled: 409,
  playback_conflict: 409,
  not_adopted: 409,
  already_adopted: 409,
  publication_pending: 409,
  episode_not_downloaded: 409,
  proposal_changed: 409,
  proposal_applied: 409,
  file_refused: 409,
  folder_access: 409,
  file_exists: 409,
  library_unavailable: 409,
  library_read_only: 409,
  speaker_in_use: 409,
  speaker_busy: 409,
  speaker_owner_conflict: 409,
  pairing_required: 409,
  pairing_completed: 409,
  hat_failed: 409,
  hat_reserved: 409,
  hat_self: 409,
  activation_failed: 409,
  too_large: 413,
  unsupported_media_type: 415,
  incompatible_media: 422,
  cleanup_refused: 422,
  upgrade_required: 426,
  too_many_attempts: 429,
  too_many_streams: 429,
  too_many_uploads: 429,
  too_many_cleanup_files: 429,
  internal_error: 500,
  persistence_failed: 500,
  secret_missing: 500,
  secret_unavailable: 500,
  invalid_ciphertext: 500,
  unsupported_ciphertext: 500,
  authentication_failed: 500,
  source_unavailable: 502,
  closed: 503,
  cleanup_unavailable: 503,
  storage_full: 507,
} as const;

type ErrorCode = keyof typeof statuses;
type ErrorDetails = {
  currentEntryId?: string | null;
  entryId?: string;
  field?: string;
  key?: string;
  limit?: number;
  reason?: string;
  version?: number;
  owner?: string | null;
  state?: 'complete';
  revisions?: unknown;
};

function apiError(
  code: ErrorCode,
  message: string,
  details?: ErrorDetails,
  headers?: HeadersInit,
): HttpError {
  return new HttpError(
    statuses[code],
    {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    } satisfies ApiErrorBody,
    headers,
  );
}

export function fail<C extends ErrorCode>(
  _status: (typeof statuses)[NoInfer<C>],
  code: C,
  message: string,
  details?: ErrorDetails,
): never {
  throw apiError(code, message, details);
}

export function invalidField(field: string, message: string): never {
  fail(400, 'invalid_field', message, { field });
}

export function unknownField(field: string, message = 'Unknown field'): never {
  fail(400, 'unknown_field', message, { field });
}

type Mapping = ErrorCode | {
  code: ErrorCode;
  field?: string;
  message?: string;
};

// Only named core failures may cross the native wire boundary. Status comes
// from the public code, never from the underlying exception family.
const mappings: Record<string, Record<string, Mapping>> = {
  PlayerError: {
    not_found: 'not_found',
    invalid_name: { code: 'invalid_name', field: 'name' },
    invalid_crossfade: { code: 'invalid_field', field: 'crossfadeMs' },
    same_player: 'same_player',
    name_conflict: 'name_conflict',
    last_player: 'last_player',
    default_player: 'default_player',
    closed: 'closed',
  },
  PlaybackError: {
    no_target: 'no_target',
    target_unavailable: 'target_unavailable',
    playback_cancelled: 'playback_cancelled',
    invalid_reference: { code: 'invalid_reference', field: 'references' },
    missing_reference: 'missing_reference',
    episode_not_downloaded: 'episode_not_downloaded',
    missing_entry: 'missing_entry',
    missing_add_anchor: { code: 'not_found', field: 'where.afterEntry' },
    queue_limit: 'queue_limit',
    queue_conflict: 'queue_conflict',
  },
  PlaylistConflictError: { playlist_conflict: 'playlist_conflict' },
  PairingCompletedError: { pairing_completed: 'pairing_completed' },
  SpeakerOwnerConflictError: {
    speaker_owner_conflict: 'speaker_owner_conflict',
  },
  HlsError: { invalid_field: { code: 'invalid_field', field: 'bitRateKbps' } },
  SecretError: {
    secret_missing: 'secret_missing',
    secret_unavailable: 'secret_unavailable',
    invalid_ciphertext: 'invalid_ciphertext',
    unsupported_ciphertext: 'unsupported_ciphertext',
    authentication_failed: 'authentication_failed',
  },
  SpeakerError: {
    not_found: 'not_found',
    invalid_field: { code: 'invalid_field', field: 'body' },
    unknown_field: 'unknown_field',
    unsupported_protocol: 'unsupported_protocol',
    not_adopted: 'not_adopted',
    already_adopted: 'already_adopted',
    speaker_in_use: 'speaker_in_use',
    speaker_busy: 'speaker_busy',
    pairing_required: 'pairing_required',
    pairing_unavailable: 'pairing_unavailable',
    persistence_failed: 'persistence_failed',
  },
  StreamError: {
    incompatible_media: 'incompatible_media',
    cannot_stream_media: 'internal_error',
  },
  CapabilityError: {
    invalid_value: { code: 'invalid_field', field: 'capabilities' },
    too_large: 'too_large',
  },
  PluginError: {
    not_found: 'not_found',
    host_not_requested: { code: 'host_not_requested', field: 'hosts' },
  },
  CandidateNotFoundError: {
    not_found: { code: 'not_found', message: 'Proposal not found' },
  },
  PublicationPendingError: {
    publication_pending: 'publication_pending',
  },
  RelocationBusyError: { publication_pending: 'publication_pending' },
  ProposalChangedError: { proposal_changed: 'proposal_changed' },
  ProposalAppliedError: { proposal_applied: 'proposal_applied' },
  FieldPublicationUnreadableError: {
    library_unavailable: 'library_unavailable',
  },
  TagFixLibraryError: { library_read_only: 'library_read_only' },
  SaveRefusedError: { file_refused: 'file_refused' },
  FolderAccessError: { folder_access: 'folder_access' },
  TagFixSelectionError: {
    invalid_selection: { code: 'invalid_field', field: 'fields' },
  },
  LyricsSelectionError: {
    invalid_selection: {
      code: 'invalid_field',
      field: 'lyricsEntries',
      message: 'Invalid lyrics entry selection for this proposal',
    },
  },
  LibraryError: {
    not_found: 'not_found',
    invalid_field: { code: 'invalid_field', field: 'body' },
    path_not_absolute: 'path_not_absolute',
    path_not_found: 'path_not_found',
    path_not_directory: 'path_not_directory',
    path_unreadable: 'path_unreadable',
    path_overlaps: 'path_overlaps',
    path_duplicate: 'path_duplicate',
    path_in_data_dir: 'path_in_data_dir',
    path_outside_library: 'path_outside_library',
  },
  LibraryUploadError: {
    not_found: 'not_found',
    library_unavailable: 'library_unavailable',
    library_read_only: 'library_read_only',
    invalid_field: { code: 'invalid_field', field: 'path' },
    upload_incomplete: 'upload_incomplete',
    unsupported_media_type: 'unsupported_media_type',
    too_large: 'too_large',
    too_many_uploads: 'too_many_uploads',
    storage_full: 'storage_full',
    file_exists: 'file_exists',
    closed: 'closed',
  },
  CleanupSessionError: {
    invalid_field: 'invalid_field',
    unknown_field: 'unknown_field',
    too_large: 'too_large',
    unsupported_media_type: 'unsupported_media_type',
    upload_incomplete: 'upload_incomplete',
    cleanup_refused: 'cleanup_refused',
    too_many_cleanup_files: 'too_many_cleanup_files',
    storage_full: 'storage_full',
    cleanup_unavailable: 'cleanup_unavailable',
    closed: 'closed',
  },
  PodcastFeedUrlError: {
    invalid_feed_url: {
      code: 'invalid_field',
      field: 'feedUrl',
      message:
        'feedUrl must be an absolute HTTP or HTTPS URL without credentials',
    },
  },
  SettingsError: {
    unknown_setting: 'unknown_setting',
    invalid_value: { code: 'invalid_field', field: 'changes' },
    revision_conflict: 'revision_conflict',
  },
  PreferenceError: {
    unknown_preference: { code: 'unknown_preference', field: 'preferences' },
    invalid_value: { code: 'invalid_field', field: 'preferences' },
    revision_conflict: 'revision_conflict',
    too_large: 'too_large',
  },
  SignInError: {
    invalid_credentials: {
      code: 'invalid_credentials',
      message: 'Wrong username or password',
    },
    too_many_attempts: {
      code: 'too_many_attempts',
      message: 'Too many sign-in attempts',
    },
  },
  UserError: {
    invalid_credentials: {
      code: 'wrong_password',
      message: 'Wrong current password',
    },
    name_taken: { code: 'name_conflict', message: 'Username is already taken' },
    last_admin: {
      code: 'last_admin',
      message: 'At least one admin account must remain',
    },
    password_too_short: {
      code: 'password_too_short',
      message: 'Password is too short',
      field: 'password',
    },
    forbidden: { code: 'forbidden', message: 'Forbidden' },
    not_found: { code: 'not_found', message: 'Not found' },
  },
  HatServiceError: {
    forbidden: { code: 'forbidden', message: 'Forbidden' },
    not_found: { code: 'not_found', message: 'Not found' },
    hat_failed: 'hat_failed',
    hat_reserved: 'hat_reserved',
    hat_self: 'hat_self',
    activation_failed: 'activation_failed',
  },
};

function coreDetails(
  error: Error,
  code: ErrorCode,
  defaultField?: string,
): ErrorDetails | undefined {
  const details: ErrorDetails = {};
  if (code === 'pairing_completed') details.state = 'complete';
  if (
    code === 'cleanup_refused' && 'reason' in error &&
    typeof error.reason === 'string'
  ) details.reason = error.reason;
  if (
    code === 'speaker_owner_conflict' && 'owner' in error &&
    (error.owner === null || typeof error.owner === 'number')
  ) details.owner = error.owner === null ? null : String(error.owner);
  if (
    error.name === 'PlaybackError' && 'anchorEntryId' in error &&
    typeof error.anchorEntryId === 'number'
  ) details.entryId = String(error.anchorEntryId);
  if (
    code === 'queue_limit' && 'limit' in error &&
    typeof error.limit === 'number'
  ) {
    details.limit = error.limit;
  }
  if (
    (code === 'queue_conflict' || code === 'playlist_conflict') &&
    'version' in error &&
    typeof error.version === 'number'
  ) {
    details.version = error.version;
  }
  if (
    code === 'queue_conflict' && 'currentEntryId' in error &&
    (typeof error.currentEntryId === 'number' || error.currentEntryId === null)
  ) details.currentEntryId = nullableWireId(error.currentEntryId);
  if (error.name === 'SettingsError' || error.name === 'PreferenceError') {
    if ('key' in error && typeof error.key === 'string') {
      details.key = error.key;
    }
    if ('revisions' in error && error.revisions !== undefined) {
      details.revisions = error.revisions;
    }
  }
  const field = code === 'unknown_field' && 'unknownField' in error &&
      typeof error.unknownField === 'string'
    ? error.unknownField
    : 'field' in error && typeof error.field === 'string'
    ? error.field
    : defaultField && (details.key ?? defaultField);
  if (field !== undefined) {
    details.field = error.name === 'HlsError' && field === 'bitRate'
      ? 'bitRateKbps'
      : field;
  }
  return Object.keys(details).length ? details : undefined;
}

function mapCoreError(
  error: unknown,
  passwordFailure: 'wrong_password' | 'forbidden',
): HttpError | undefined {
  if (
    !(error instanceof Error) || !('code' in error) ||
    typeof error.code !== 'string'
  ) return;
  if (!Object.hasOwn(mappings, error.name)) return;
  const family = mappings[error.name];
  if (!Object.hasOwn(family, error.code)) return;
  const mapping = family[error.code];
  const publicError = typeof mapping === 'string' ? { code: mapping } : mapping;
  if (
    publicError.code === 'wrong_password' && passwordFailure === 'forbidden'
  ) {
    return apiError('forbidden', 'Forbidden');
  }
  const code = (publicError.code === 'invalid_field' &&
      'unknownField' in error && typeof error.unknownField === 'string')
    ? 'unknown_field'
    : publicError.code;
  const details = coreDetails(error, code, publicError.field);
  const seconds = 'retryAfterSeconds' in error
    ? error.retryAfterSeconds
    : undefined;
  const headers = code === 'too_many_attempts' && typeof seconds === 'number'
    ? { 'Retry-After': String(seconds) }
    : undefined;
  return apiError(code, publicError.message ?? error.message, details, headers);
}

/** Unknown failures go to the generic internal_error handler. */
export async function core<T>(
  operation: () => Promise<T>,
  passwordFailure: 'wrong_password' | 'forbidden' = 'wrong_password',
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw mapCoreError(error, passwordFailure) ?? error;
  }
}
