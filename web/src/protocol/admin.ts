import type { JsonValue, UserRef } from './types.ts';

export interface User extends UserRef {
  displayName: string;
  email: string | null;
  role: 'user' | 'admin';
  rights: string[];
  createdAtMs: number;
  lastLoginAtMs: number | null;
  lastAccessAtMs: number | null;
}

export interface AdminLibrary {
  id: string;
  name: string;
  path: string;
  isAvailable: boolean;
}

export interface UploadedLibraryFile {
  libraryId: string;
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface LibraryStats {
  songCount: number;
  albumCount: number;
  artistCount: number;
  fileCount: number;
  sizeBytes: number;
  durationMs: number;
  problemCount: number;
  lastScanStartedAtMs: number;
  lastScanEndedAtMs: number;
  lastScanMode: ScanMode;
  isAvailable: boolean;
}

export type ScanMode = 'quick' | 'full';

export interface ScanFolder {
  libraryId: string;
  path: string;
}

export interface ScanScope {
  libraries: string[] | null;
  folder: ScanFolder | null;
}

export type ScanSelection = ScanScope & { scopes: ScanScope[] | null };

export interface QueuedScan {
  mode: ScanMode;
  scope: ScanSelection;
}

export interface Scan {
  isScanning: boolean;
  count: number;
  folderCount: number;
  lastScanEndedAtMs: number | null;
  lastScanStartedAtMs: number | null;
  lastError: string | null;
  queued: QueuedScan | null;
  phase: 'walking' | 'reading' | 'publishing' | null;
  mode: ScanMode | null;
  scope: ScanSelection | null;
  librariesDone: number | null;
  librariesTotal: number | null;
  filesSeen: number | null;
  filesRead: number | null;
  problems: number | null;
  startedAtMs: number | null;
  elapsedMs: number | null;
}

export interface ScanProblem {
  runId: string;
  libraryId: string;
  path: string;
  message: string;
  kind:
    | 'folderUnreadable'
    | 'rootUnavailable'
    | 'tagsUnreadable'
    | 'noStreams'
    | 'fingerprintFailed';
}

type SettingScalar = string | number | boolean;
export type SettingValue = SettingScalar | SettingScalar[] | null;

/** The declared keywords, passed through as written: absent means not set. */
export interface SettingSchema {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array';
  title?: string;
  description?: string;
  enum?: (SettingScalar | SettingScalar[])[];
  items?: SettingSchema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  default?: SettingValue;
  writeOnly?: boolean;
  // The API omits top-level storage metadata, but passes through item schemas.
  storage?: 'onOff' | 'clampedNumberList';
  reference?: 'user';
  seed?: 'firstAdmin';
}

export interface Setting {
  key: string;
  owner: string;
  category: string;
  schema: SettingSchema;
  value: SettingValue;
  default: SettingValue;
  revision: number;
  source: 'stored' | 'default';
  isWriteOnly: boolean;
  isSet: boolean;
  isInvalid: boolean;
}

export interface PluginHost {
  host: string;
  reason: string | null;
  ratePerMinute: number | null;
}

export interface PluginCapability {
  id: string;
  accepts: string;
  provides: string[];
  requires: string[];
}

export interface PluginNetwork {
  requestedHosts: PluginHost[];
  approvedHosts: string[];
}

export interface Plugin {
  id: string;
  name: string;
  version: string | null;
  origin: 'builtin' | 'override';
  state:
    | 'discovered'
    | 'disabled'
    | 'starting'
    | 'ready'
    | 'failed'
    | 'stopping';
  error: string | null;
  capabilities: PluginCapability[];
  network: PluginNetwork;
  settingKeys: string[];
  discovery: 'startup';
}

export interface PluginSettingsSchema {
  type: 'object';
  properties: Record<string, SettingSchema>;
}

/** Stands in for a write-only value, which is never returned. */
export interface SecretStatus {
  isSet: boolean;
}

export interface PluginSettings {
  schema: PluginSettingsSchema;
  values: Record<string, SettingValue | SecretStatus>;
  revisions: Record<string, number>;
}

export interface PluginDetail extends Plugin {
  isEnabled: boolean;
  hosts: string[];
  settings: PluginSettings;
}

export interface PublicationError {
  code: string;
  message: string;
}

export interface PublicationStatus {
  state: 'none' | 'pending' | 'failed';
  error: PublicationError | null;
  attempts: number;
  updatedAtMs: number | null;
}

/** How far an accepted cover got into the songs of its album. */
export interface ProposalFiles {
  songCount: number;
  changedCount: number;
  /** Songs that can't take it, each with a reason to show. */
  refused: { songId: string; title: string; code: string; message: string }[];
  /** Songs that could not be read or saved so far. */
  waitingCount: number;
}

export interface Proposal {
  id: string;
  entityType: 'album' | 'song' | 'artist';
  entityId: string;
  /** `path` only on servers with file-names, with `details.names`. */
  kind: 'cover' | 'fields' | 'lyrics' | 'path';
  state: 'open' | 'accepted' | 'rejected' | 'edited';
  source: string;
  confidence: 'strong' | 'medium' | 'low' | null;
  libraryId: string | null;
  origin: string;
  imageHash: string;
  imageExt: string;
  /** Absent on servers older than proposal images. */
  imageUrl?: string | null;
  details: Record<string, JsonValue>;
  foundAtMs: number;
  decidedAtMs: number | null;
  /** Absent on servers without proposal-publication-status. */
  publication?: PublicationStatus;
  /** Absent on older servers, null when nothing was saved yet. */
  files?: ProposalFiles | null;
  /** Why the song's file can't take an open proposal, if that is known.
   * Absent on servers without proposal-refusals. */
  refusal?: { code: string; message: string } | null;
  /** Songs that can't take an open album cover, as far as anybody knows. Only
   * in the detail of one proposal, null when there are none.
   * Absent on servers without proposal-refusals. */
  forecast?: Pick<ProposalFiles, 'songCount' | 'refused'> | null;
}

/** A file that stays in its folder when an album gets other names. */
export type StayReason =
  | 'unknown'
  | 'folder'
  | 'names_old_files'
  | 'unreadable_song'
  | 'same_name'
  | 'several_songs';

/** `details.names` of a `path` proposal. All paths are library-relative. */
export interface AlbumNames {
  albumName: string | null;
  artistName: string | null;
  /** The folders of its songs now. */
  from: string[];
  to: string;
  songCount: number;
  files: {
    kind: 'song' | 'lyrics' | 'picture';
    songId: string | null;
    old: string;
    new: string;
  }[];
  /** Ends after 200. */
  staying: { path: string; reason: StayReason }[];
  stayingCount: number;
  /** Folders with songs of other albums, whose other files all stay. */
  sharedFolders: string[];
  /** The first new folder that can't get the owner, group or permissions of
   * the old one. Accepting takes `isOtherAccessAllowed` then. */
  otherAccess: string | null;
}

export interface LibraryNaming {
  isEnabled: boolean;
  template: string;
}

/** What a template would do to a library. */
export interface NamingPreview {
  albumCount: number;
  renamedCount: number;
  tidyCount: number;
  unnamedCount: number;
  examples: { old: string; new: string }[];
  /** Why albums get no names, each reason with its count. */
  reasons: { albumCount: number; message: string }[];
  /** Those albums, each with its reason. Ends after 200. */
  unnamed: {
    albumId: string;
    name: string | null;
    artistName: string | null;
    code: string;
    message: string;
  }[];
  /** Why no album of this library can be moved. */
  problem: { code: string; message: string } | null;
}

export interface FileMoves {
  /** Albums since there was last nothing to move. */
  albumCount: number;
  /** Those which came to an end, moved or refused. */
  doneCount: number;
  /** Why the next one has not begun. */
  waitingFor: 'scan' | 'interrupted' | null;
}

export type TagField =
  | 'title'
  | 'artists'
  | 'album'
  | 'albumArtists'
  | 'genre'
  | 'trackNumber';
export interface ProposalBatchResult {
  id: string;
  proposal: Proposal | null;
  error: { code: string; message: string } | null;
}

export interface HatError {
  phase: string;
  code: string;
  message: string;
  file: string | null;
}

export interface HatMount {
  folder: string;
  prefix: string;
}

export interface HatPorts {
  claimed: number[];
  actual: number[];
}

export interface Hat {
  name: string;
  state: 'found' | 'loaded' | 'active' | 'failed';
  isActive: boolean;
  isPendingRestart: boolean;
  isSetup: boolean;
  errors: HatError[];
  mounts: HatMount[];
  ports: HatPorts;
  settings: string[];
}

export interface Hats {
  hats: Hat[];
  isRestartRequired: boolean;
}

export interface LogRecord {
  sequence: number;
  recordedAtMs: number;
  level: string;
  component: string;
  event: string;
  message: string;
  fields: Record<string, JsonValue>;
}

export interface LogPage {
  records: LogRecord[];
  next: number | null;
}
