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

export interface ApiIdentity {
  version: 1;
  features: string[];
}

export interface Server {
  version: string;
  api: ApiIdentity;
  songsBatchMaxIds?: number;
  startedAtMs: number;
  uptimeMs: number;
  listens: {
    hostname: string;
    port: number;
    kind: 'default' | 'extra';
    hats: string[];
  }[] | null;
  hats:
    | { active: string[]; failed: string[]; isRestartRequired: boolean }
    | null;
  warnings: { code: string; message: string }[] | null;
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
  metadata: {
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
    discTitles: { disc: number; title: string }[];
  } | null;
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

export interface Episode {
  id: string;
  podcastId: string;
  title: string | null;
  description: string | null;
  publishedAtMs: number | null;
  durationMs: number | null;
  status: 'new' | 'downloading' | 'completed' | 'error' | 'deleted' | 'skipped';
  artwork: Artwork | null;
}

export type PlaybackState = 'starting' | 'playing' | 'paused' | 'stopped';
export type PlaybackMedia = { kind: 'song'; song: PlaybackSong } | {
  kind: 'station' | 'url';
  media: {
    title: string | null;
    artistName: string | null;
    durationMs: number | null;
    mode: 'live' | 'finite' | 'unknown';
    isSeekable: boolean;
    streamTitle: string | null;
  };
};

export interface NowPlayingClock {
  positionMs: number | null;
  positionAtMs: number;
  startedAtMs: number | null;
  reportedAtMs: number;
  state: PlaybackState;
  playbackRate: number;
}

type ServerPlayback = PlaybackMedia & {
  playbackSource: 'server';
  label: string;
  playerId: string;
  playerName: string;
  commander: UserRef | null;
  speakers: { id: string; name: string }[];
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
  capabilities: { isLive: boolean; isSeekable: boolean };
  current:
    | (ServerPlayback & Omit<NowPlayingClock, 'state'> & { entryId: string })
    | null;
  speakers: PlayerSpeaker[];
}

export type QueueItem = PlaybackMedia & {
  entryId: string;
  position: number;
  reference: { kind: 'song' | 'station'; id: string } | {
    kind: 'url';
    url: string;
  };
};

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
  abilities: {
    isVolumeSupported: boolean;
    isSeekSupported: boolean;
    isPinSupported: boolean;
    isPasswordSupported: boolean;
    formats: string[];
  } | null;
  state: {
    preparation: {
      state: 'unresolved' | 'preparing' | 'ready' | 'failed';
      targetRevision: number;
      source: string | null;
      expiresAtMs: number | null;
      error: SpeakerError | null;
    };
    connection: 'disconnected' | 'connecting' | 'connected' | 'failed';
    error: SpeakerError | null;
  };
  airplay: {
    connectionStrategy: ConnectionStrategy;
    authentication: 'none' | 'passwordRequired' | 'pinRequired';
    pairing: SpeakerPairing | null;
  } | null;
}

export type SpeakerEntry = Speaker | {
  id: string;
  isIgnored: true;
  isAdopted: false;
  isDiscovered: false;
};
