// Native /api/v1 wire contracts. IDs and returned media URLs are opaque.
export type JsonValue = null | boolean | number | string | JsonValue[] | {
  [key: string]: JsonValue;
};

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface UserRef {
  id: string;
  username: string;
}

export interface SessionLabel {
  id: string;
  deviceName: string;
}

export interface AccountSession extends SessionLabel {
  userAgent: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  isCurrent: boolean;
}

export type SessionList = Page & { sessions: AccountSession[] };

// `sessionId` is present when kind is session; other kinds are open on read.
export interface MeAuth {
  kind: string;
  sessionId?: string;
}

export interface Me extends UserRef {
  displayName: string;
  email: string | null;
  role: 'user' | 'admin';
  rights: string[];
  lastLoginAtMs: number | null;
  auth: MeAuth;
  session: SessionLabel | null;
}

/** Names this contract defines. Received lists stay open: ignore the rest. */
export type ApiFeature =
  | 'podcasts-write'
  | 'shares'
  | 'playlists-write'
  | 'playlists-versioned'
  | 'radio-write'
  | 'radio-stream'
  | 'personal'
  | 'bookmarks'
  | 'downloads'
  | 'admin-users-delete'
  | 'proposals'
  | 'proposal-publication-status'
  | 'tag-fixes'
  | 'proposal-refusals'
  | 'songs-batch'
  | 'queue-move-relative'
  | 'speaker-transfer-precondition'
  | 'speaker-pair-cancel'
  | 'library-upload'
  | 'podcast-episode-stream'
  | 'podcast-progress'
  | 'cleanup-files'
  | 'queue-play-entry'
  | 'queue-episodes'
  | 'file-names'
  | 'queue-remove-guarded';

/** Names this contract defines. Received lists stay open: ignore the rest. */
export type ApiRight =
  | 'admin.events'
  | 'admin.hats'
  | 'admin.libraries'
  | 'admin.log'
  | 'admin.plugins'
  | 'admin.privatePlaylists'
  | 'admin.proposals'
  | 'admin.scans'
  | 'admin.serverDiagnostics'
  | 'admin.settings'
  | 'admin.users';

export interface ApiIdentity {
  version: 1;
  features: string[];
}

export interface ServerListen {
  hostname: string;
  port: number;
  kind: 'default' | 'extra';
  hats: string[];
}

export interface ServerHats {
  active: string[];
  failed: string[];
  isRestartRequired: boolean;
}

export interface ServerWarning {
  code: string;
  message: string;
}

export interface Server {
  version: string;
  api: ApiIdentity;
  /** Absent on servers without songs-batch. */
  songsBatchMaxIds?: number;
  startedAtMs: number;
  uptimeMs: number;
  listens: ServerListen[] | null;
  hats: ServerHats | null;
  warnings: ServerWarning[] | null;
}

export interface PreferencesSnapshot {
  preferences: Record<string, JsonValue>;
  revisions: Record<string, number>;
  defaults: Record<string, JsonValue>;
}

export const eventCollections = [
  'players',
  'queue',
  'speakers',
  'now-playing',
  'libraries',
  'playlists',
  'radio-stations',
  'podcasts',
  'podcast-episodes',
  'podcast-progress',
  'shares',
  'personal',
  'bookmarks',
  'saved-queue',
  'preferences',
  'me',
  'sessions',
  'scans',
  'settings',
  'plugins',
  'hats',
  'proposals',
  'users',
] as const;
export type EventCollection = typeof eventCollections[number];

export interface Invalidation {
  ids: string[] | '*';
  aspects: string[];
}

export interface HelloFrame {
  type: 'hello';
  version: 1;
  api: ApiIdentity;
  heartbeatMs: number;
  bootId: string;
}

export type EventFrame = HelloFrame | { type: 'ping' } | {
  type: 'changed';
  events: Record<string, Invalidation>;
};

export interface Page {
  total: number;
  offset: number;
  limit: number;
}

export interface Personal {
  isStarred: boolean;
  starredAtMs: number | null;
  rating: number | null;
  playCount: number;
  lastPlayedAtMs: number | null;
}

export interface Artwork {
  url: string;
  version: string;
  width: number | null;
  height: number | null;
  thumbHash: string | null;
  dominantColor: string | null;
}

export interface UploadedArtwork extends Artwork {
  sourceHash: string;
  sourceKind: string;
  mime: string;
}

export interface PlaybackSong {
  id: string;
  title: string | null;
  label: string;
  albumId: string | null;
  albumName: string | null;
  albumLabel: string | null;
  artistId: string | null;
  artistName: string | null;
  artistLabel: string;
  durationMs: number | null;
  isVideo: boolean;
  streamUrl: string;
  hlsUrl: string | null;
  /** Absent on older playback endpoints. */
  artwork?: Artwork | null;
}

export interface Song extends PlaybackSong {
  libraryId: string | null;
  path: string | null;
  fileName: string;
  albumFolderName: string | null;
  track: number | null;
  disc: number | null;
  sizeBytes: number | null;
  genre: string | null;
  year: number | null;
  firstSeenMs: number | null;
  suffix: string;
  contentType: string;
  metadata: SongMetadata | null;
  artwork: Artwork | null;
  personal: Personal;
}

export interface Bookmark {
  songId: string;
  positionMs: number;
  comment: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  song: Song;
}

export interface SavedQueue {
  songIds: string[];
  currentIndex: number;
  positionMs: number;
  positionAtMs: number;
  updatedAtMs: number;
  changedBy: string | null;
}

export interface SavedQueueSnapshot {
  queue: SavedQueue | null;
  version: number;
}

type StreamProtocol = 'http' | 'hls';

export interface DirectPlayProfile {
  containers: string[];
  audioCodecs: string[];
  protocols: StreamProtocol[];
  maxAudioChannels: number | null;
}

export interface TranscodingProfile {
  container: string;
  audioCodec: string;
  protocol: StreamProtocol;
  maxAudioChannels: number | null;
}

export interface CodecLimitation {
  name:
    | 'audioChannels'
    | 'audioBitrateKbps'
    | 'audioProfile'
    | 'audioSamplerate'
    | 'audioBitdepth';
  comparison: 'equals' | 'notEquals' | 'lessThanEqual' | 'greaterThanEqual';
  values: string[];
  isRequired: boolean;
}

export interface CodecProfile {
  type: 'audioCodec';
  name: string;
  limitations: CodecLimitation[];
}

export interface PlaybackCapabilities {
  name: string;
  platform: string;
  maxAudioBitrateKbps: number | null;
  maxTranscodingAudioBitrateKbps: number | null;
  directPlayProfiles: DirectPlayProfile[];
  transcodingProfiles: TranscodingProfile[];
  codecProfiles: CodecProfile[];
}

export interface SongMetadata {
  bitRateKbps: number | null;
  bitDepth: number | null;
  sampleRate: number | null;
  channels: number | null;
  trackGain: number | null;
  trackPeak: number | null;
  albumGain: number | null;
  albumPeak: number | null;
  baseGain: number | null;
  recordingMusicBrainzId: string | null;
  artistMusicBrainzId: string | null;
  albumArtistMusicBrainzId: string | null;
  isrc: string[];
  genres: string[];
  moods: string[];
  comment: string | null;
  sortTitle: string | null;
  artistSortName: string | null;
  albumArtistSortName: string | null;
  bpm: number | null;
  explicit: 'explicit' | 'clean' | null;
  discSubtitle: string | null;
  albumMusicBrainzId: string | null;
  recordLabels: string[];
  releaseTypes: string[];
  releaseDate: string | null;
  originalReleaseDate: string | null;
  isCompilation: boolean;
  version: string | null;
  albumSortName: string | null;
}

export interface DiscTitle {
  disc: number;
  title: string;
}

export interface AlbumMetadata {
  musicBrainzId: string | null;
  recordLabels: string[];
  releaseTypes: string[];
  genres: string[];
  moods: string[];
  releaseDate: string | null;
  originalReleaseDate: string | null;
  isCompilation: boolean;
  version: string | null;
  sortName: string | null;
  explicit: 'explicit' | 'clean' | null;
  discTitles: DiscTitle[];
}

export interface Album {
  id: string;
  name: string | null;
  label: string;
  folderName: string;
  artistId: string | null;
  artistName: string | null;
  artistLabel: string;
  artistKind: 'tagged' | 'shared' | 'various' | 'unknown';
  songCount: number;
  durationMs: number;
  year: number | null;
  createdAtMs: number | null;
  artwork: Artwork | null;
  metadata: AlbumMetadata | null;
  personal: Personal;
}

export interface Artist {
  id: string;
  kind: 'artist' | 'various' | 'unknown';
  name: string | null;
  label: string;
  musicBrainzId: string | null;
  sortName: string | null;
  albumCount: number;
  artwork: Artwork | null;
  personal: Personal;
}

export interface Playlist {
  id: string;
  name: string;
  comment: string | null;
  owner: UserRef;
  isPublic: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  songCount: number;
  durationMs: number;
  artwork: Artwork | null;
  /** Absent on servers without playlists-versioned. */
  version?: number;
}

export interface Share {
  id: string;
  url: string;
  owner: UserRef;
  kind: 'song' | 'album' | 'playlist' | 'artist';
  ids: string[];
  description: string | null;
  expiresAtMs: number | null;
  isDownloadable: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  lastVisitedAtMs: number | null;
  visitCount: number;
}

export interface RadioStation {
  id: string;
  name: string;
  streamUrl: string;
  homePageUrl: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  artwork: Artwork | null;
}

export interface Podcast {
  id: string;
  feedUrl: string;
  title: string | null;
  description: string | null;
  status: 'new' | 'completed' | 'error';
  lastRefreshedAtMs: number | null;
  artwork: Artwork | null;
}

export interface PodcastProgress {
  positionMs: number;
  isPlayed: boolean;
  changedAtMs: number;
}

export interface Episode {
  id: string;
  podcastId: string;
  title: string | null;
  description: string | null;
  publishedAtMs: number | null;
  durationMs: number | null;
  status: 'new' | 'downloading' | 'completed' | 'error' | 'deleted' | 'skipped';
  artwork: Artwork | null;
  /** Null without a playable copy; absent without podcast-episode-stream. */
  streamUrl?: string | null;
  /** Personal to the authenticated caller; absent on older servers. */
  progress?: PodcastProgress | null;
}

export type PlaybackState = 'starting' | 'playing' | 'paused' | 'stopped';

export interface SongMedia {
  kind: 'song';
  song: PlaybackSong;
}

export interface WebMediaFacts {
  title: string | null;
  artistName: string | null;
  durationMs: number | null;
  mode: 'live' | 'finite' | 'unknown';
  isSeekable: boolean;
  streamTitle: string | null;
}

export interface WebMedia {
  kind: 'station' | 'url';
  media: WebMediaFacts;
}

export interface PlaybackEpisode {
  id: string;
  title: string | null;
  podcastId: string;
  podcastTitle: string | null;
  durationMs: number | null;
  artwork: Artwork | null;
}

export interface EpisodeMedia {
  kind: 'episode';
  episode: PlaybackEpisode;
}

export type PlaybackMedia = SongMedia | EpisodeMedia | WebMedia;

export interface PlaybackClock {
  positionMs: number | null;
  positionAtMs: number;
  startedAtMs: number | null;
  reportedAtMs: number;
  playbackRate: number;
}

export interface NowPlayingClock extends PlaybackClock {
  state: PlaybackState;
}

export interface PlaybackRoom {
  id: string;
  name: string;
}

export type ServerPlayback = PlaybackMedia & {
  playbackSource: 'server';
  label: string;
  playerId: string;
  playerName: string;
  commander: UserRef | null;
  speakers: PlaybackRoom[];
};

/** The state is the player's own, one level up. */
export type CurrentPlayback = ServerPlayback & PlaybackClock & {
  entryId: string;
};
export type ServerNowPlaying = ServerPlayback & NowPlayingClock;
export type AppNowPlaying = PlaybackMedia & NowPlayingClock & {
  playbackSource: 'app';
  user: UserRef;
  client: string;
  appPlayerId: string;
};

export interface PlayerSummary {
  id: string;
  name: string;
  isDefault: boolean;
  state: PlaybackState;
}

export interface PlayerSpeaker {
  id: string;
  name: string;
  isLinked: boolean;
}

export interface PlayerCapabilities {
  isLive: boolean;
  isSeekable: boolean;
}

export interface PlayerDetails extends PlayerSummary {
  queueVersion: number;
  repeat: 'off' | 'all' | 'single';
  isConsumeEnabled: boolean;
  isShuffleEnabled: boolean;
  shuffleMethod: 'melofon' | 'preshuffle' | 'random';
  crossfadeMs: number;
  volume: number;
  positionMs: number;
  positionAtMs: number;
  durationMs: number;
  capabilities: PlayerCapabilities;
  current: CurrentPlayback | null;
  speakers: PlayerSpeaker[];
}

export interface CatalogReference {
  kind: 'song' | 'station' | 'episode';
  id: string;
}

export interface UrlReference {
  kind: 'url';
  url: string;
}

export type QueueItem = PlaybackMedia & {
  entryId: string;
  position: number;
  reference: CatalogReference | UrlReference;
};

export interface QueueAddition {
  version: number;
  count: number;
  items: QueueItem[];
}

export interface QueuePage extends Page {
  version: number;
  currentEntryId: string | null;
  startIndex: number;
  view: 'upNext' | 'all';
  items: QueueItem[];
}

export type ConnectionStrategy = 'melofon' | 'owntone' | 'audiostation';
export type SpeakerError = { code: string; message: string };
export interface SpeakerPairing {
  state:
    | 'preparing'
    | 'awaitingPin'
    | 'pairing'
    | 'complete'
    | 'failed'
    | 'cancelled';
  isSaved: boolean;
  error: SpeakerError | null;
}

export interface SpeakerAbilities {
  isVolumeSupported: boolean;
  isSeekSupported: boolean;
  isPinSupported: boolean;
  isPasswordSupported: boolean;
  formats: string[];
}

export interface SpeakerPreparation {
  state: 'unresolved' | 'preparing' | 'ready' | 'failed';
  targetRevision: number;
  source: string | null;
  expiresAtMs: number | null;
  error: SpeakerError | null;
}

export interface SpeakerState {
  preparation: SpeakerPreparation;
  connection: 'disconnected' | 'connecting' | 'connected' | 'failed';
  error: SpeakerError | null;
}

export interface SpeakerAirplay {
  connectionStrategy: ConnectionStrategy;
  authentication: 'none' | 'passwordRequired' | 'pinRequired';
  pairing: SpeakerPairing | null;
}

export interface Speaker {
  id: string;
  name: string;
  protocol: string;
  address: string | null;
  port: number | null;
  model: string | null;
  isSelected: boolean;
  playerId: string | null;
  isLinked: boolean;
  volume: number;
  isAdopted: boolean;
  isDiscovered: boolean;
  isIgnored: boolean;
  abilities: SpeakerAbilities | null;
  state: SpeakerState;
  airplay: SpeakerAirplay | null;
}

/** An ignored speaker known by its identity alone. */
export interface SpeakerIgnoreMarker {
  id: string;
  isIgnored: true;
  isAdopted: false;
  isDiscovered: false;
}

export type SpeakerEntry = Speaker | SpeakerIgnoreMarker;
