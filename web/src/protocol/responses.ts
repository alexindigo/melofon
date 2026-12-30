// The one definition of what every /api/v1 route answers with. Clients read
// these types; the server's handlers are checked against them.
import type {
  AdminLibrary,
  FileMoves,
  Hat,
  Hats,
  LibraryNaming,
  LibraryStats,
  LogPage,
  NamingPreview,
  Plugin,
  PluginDetail,
  Proposal,
  ProposalBatchResult,
  Scan,
  ScanProblem,
  Setting,
  UploadedLibraryFile,
  User,
} from './admin.ts';
import type {
  AlbumDetail,
  ArtistInfo,
  CatalogStatistics,
  CollectionPage,
  FolderResults,
  Genre,
  IndexedPage,
  Library,
  PlaylistSongs,
  SearchResults,
  SongBatch,
} from './catalog.ts';
import type { Sent } from './compatibility.ts';
import type { LyricsVariant } from './lyrics.ts';
import type {
  Album,
  AppNowPlaying,
  Artist,
  Bookmark,
  Episode,
  Me,
  Personal,
  PlaybackCapabilities,
  PlayerDetails,
  PlayerSpeaker,
  PlayerSummary,
  Playlist,
  Podcast,
  PreferencesSnapshot,
  QueueAddition,
  QueueItem,
  QueuePage,
  RadioStation,
  SavedQueueSnapshot,
  Server,
  ServerNowPlaying,
  SessionList,
  Share,
  Song,
  Speaker,
  SpeakerEntry,
  SpeakerPairing,
  UploadedArtwork,
} from './types.ts';
import type { Video, VideoDiscovery } from './video.ts';
import type { CleanupSuggestionsResponse } from './cleanup.ts';

/** Successful JSON answers, keyed as API.md writes routes, without /api/v1.
 * Where the request selects between answers, the entry is their union. */
export interface ApiResponses {
  'POST /cleanup/suggestions': CleanupSuggestionsResponse;
  'POST /session': { me: Me; key: string | null };
  'GET /me': { me: Me };
  'PATCH /me': { me: Me };
  'PUT /me/password': { user: User };
  'GET /me/sessions': SessionList;
  'GET /me/preferences': PreferencesSnapshot;
  'PATCH /me/preferences': PreferencesSnapshot;
  'GET /me/bookmarks': CollectionPage<'bookmarks', Bookmark>;
  'PUT /me/bookmarks/{songId}': { bookmark: Bookmark };
  'GET /me/queue': SavedQueueSnapshot;
  'PUT /me/queue': SavedQueueSnapshot;
  'GET /me/playback-capabilities': {
    capabilities: PlaybackCapabilities | null;
  };
  'PUT /me/playback-capabilities': { capabilities: PlaybackCapabilities };
  'POST /me/playback': { accepted: true };

  'GET /server': { server: Server };

  'GET /libraries': CollectionPage<'libraries', Library>;
  'GET /search': SearchResults;
  'GET /songs': IndexedPage<'songs', Song> | SongBatch;
  'GET /songs/{id}': { song: Song };
  'PUT /songs/{id}/star': { personal: Personal };
  'PUT /songs/{id}/rating': { personal: Personal };
  'GET /songs/{id}/lyrics': { lyrics: LyricsVariant[] };
  'GET /songs/{id}/playlists': CollectionPage<'playlists', Playlist>;
  'GET /songs/{id}/mix': CollectionPage<'songs', Song>;
  'GET /albums': IndexedPage<'albums', Album>;
  'GET /albums/{id}': { album: AlbumDetail };
  'PUT /albums/{id}/star': { personal: Personal };
  'PUT /albums/{id}/rating': { personal: Personal };
  'GET /albums/{id}/mix': CollectionPage<'songs', Song>;
  'GET /artists': IndexedPage<'artists', Artist>;
  'GET /artists/{id}': { artist: Artist };
  'PUT /artists/{id}/star': { personal: Personal };
  'PUT /artists/{id}/rating': { personal: Personal };
  'GET /artists/{id}/albums': IndexedPage<'albums', Album>;
  'GET /artists/{id}/info': { info: ArtistInfo };
  'GET /artists/{id}/top-songs': CollectionPage<'songs', Song>;
  'GET /artists/{id}/mix': CollectionPage<'songs', Song>;
  'GET /genres': CollectionPage<'genres', Genre>;
  'GET /folders': FolderResults;
  'GET /playlists': CollectionPage<'playlists', Playlist>;
  'POST /playlists': { playlist: Playlist };
  'GET /playlists/{id}': { playlist: Playlist };
  'PATCH /playlists/{id}': { playlist: Playlist };
  'GET /playlists/{id}/songs': PlaylistSongs;
  'POST /playlists/{id}/songs': { playlist: Playlist };
  'PATCH /playlists/{id}/songs': { playlist: Playlist };
  'GET /shares': CollectionPage<'shares', Share>;
  'POST /shares': { share: Share };
  'GET /shares/{id}': { share: Share };
  'PATCH /shares/{id}': { share: Share };
  'GET /podcasts': CollectionPage<'podcasts', Podcast>;
  'POST /podcasts': { podcast: Podcast };
  'POST /podcasts/refresh': { accepted: true };
  'GET /podcasts/{id}': { podcast: Podcast };
  'POST /podcasts/{id}/refresh': { accepted: true };
  'GET /podcasts/{id}/episodes': CollectionPage<'episodes', Episode>;
  'GET /podcast-episodes/{id}': { episode: Episode };
  'PUT /podcast-episodes/{id}/progress': {
    progress: NonNullable<Episode['progress']>;
  };
  'POST /podcast-episodes/{id}/download': { episode: Episode };
  'GET /radio-stations': CollectionPage<'radioStations', RadioStation>;
  'POST /radio-stations': { radioStation: RadioStation };
  'GET /radio-stations/{id}': { radioStation: RadioStation };
  'PATCH /radio-stations/{id}': { radioStation: RadioStation };
  'PUT /radio-stations/{id}/artwork': { artwork: UploadedArtwork | null };
  'GET /statistics': { statistics: CatalogStatistics };
  'GET /videos': CollectionPage<'videos', Song>;
  'GET /videos/{id}': { video: Video };
  'GET /videos/{id}/playback': VideoDiscovery;

  'GET /players': CollectionPage<'players', PlayerSummary>;
  'POST /players': { player: PlayerSummary };
  'GET /players/{id}': { player: PlayerDetails };
  'PATCH /players/{id}': { player: PlayerDetails };
  'PUT /players/{id}/volume': { player: PlayerDetails };
  'PUT /players/{id}/speakers/{speakerId}': { speaker: PlayerSpeaker };
  'PATCH /players/{id}/speakers/{speakerId}': { speaker: PlayerSpeaker };
  'GET /players/{id}/queue': QueuePage;
  'POST /players/{id}/queue/items': QueueAddition;
  'PATCH /players/{id}/queue/items/{entryId}': { entry: QueueItem };
  'GET /now-playing':
    & CollectionPage<'nowPlaying', ServerNowPlaying | AppNowPlaying>
    & { observedAtMs: number };
  'GET /speakers': CollectionPage<'speakers', SpeakerEntry>;
  'POST /speakers': { speaker: Speaker };
  'GET /speakers/{id}': { speaker: SpeakerEntry };
  'PATCH /speakers/{id}': { speaker: Speaker };
  'POST /speakers/{id}/adopt': { speaker: Speaker };
  'POST /speakers/{id}/ignore': { speaker: SpeakerEntry };
  'PUT /speakers/{id}/volume': { speaker: Speaker };
  'POST /speakers/{id}/retry': { speaker: Speaker };
  'PUT /speakers/{id}/password': { password: { isSet: boolean } };
  'POST /speakers/{id}/pair': { pairing: SpeakerPairing };
  'POST /speakers/{id}/pin': { pairing: SpeakerPairing };

  'GET /admin/users': CollectionPage<'users', User>;
  'POST /admin/users': { user: User };
  'GET /admin/users/{id}': { user: User };
  'PATCH /admin/users/{id}': { user: User };
  'PUT /admin/users/{id}/password': { user: User };
  'GET /admin/users/{id}/sessions': SessionList;
  'GET /admin/libraries': CollectionPage<'libraries', AdminLibrary>;
  'POST /admin/libraries': { library: AdminLibrary };
  'GET /admin/libraries/{id}': {
    library: AdminLibrary & { stats: LibraryStats | null };
  };
  'PATCH /admin/libraries/{id}': { library: AdminLibrary };
  'GET /admin/libraries/{id}/naming': { naming: LibraryNaming };
  'PATCH /admin/libraries/{id}/naming': { naming: LibraryNaming };
  'POST /admin/libraries/{id}/naming/preview': { preview: NamingPreview };
  'GET /admin/moves': { moves: FileMoves };
  'POST /admin/moves/stop': { stoppedCount: number };
  'PUT /admin/libraries/{id}/files': { file: UploadedLibraryFile };
  'POST /admin/scans': { scan: Scan };
  'GET /admin/scans/current': { scan: Scan };
  'GET /admin/scans/last/problems': CollectionPage<'problems', ScanProblem> & {
    isTruncated: boolean;
  };
  'GET /admin/settings': CollectionPage<'settings', Setting>;
  'PATCH /admin/settings': { settings: Setting[] };
  'GET /admin/settings/{key}': { setting: Setting };
  'GET /admin/plugins': CollectionPage<'plugins', Plugin>;
  'GET /admin/plugins/{id}': { plugin: PluginDetail };
  'PATCH /admin/plugins/{id}': { plugin: PluginDetail };
  'GET /admin/proposals': CollectionPage<'proposals', Proposal>;
  'GET /admin/proposals/{id}': { proposal: Proposal };
  'POST /admin/proposals/{id}/accept': { proposal: Proposal };
  'POST /admin/proposals/{id}/revert': { proposal: Proposal };
  'POST /admin/proposals/accept': { results: ProposalBatchResult[] };
  'POST /admin/proposals/{id}/reject': { proposal: Proposal };
  'GET /admin/hats': CollectionPage<'hats', Hat> & Hats;
  'POST /admin/hats/rescan': Hats;
  'PUT /admin/hats/{name}/active': { hat: Hat };
  'GET /admin/log': LogPage;
}

export type ApiRoute = keyof ApiResponses;
export type ApiResponse<R extends ApiRoute> = ApiResponses[R];

/** What this server must send for a route, including later additions. */
export type SentResponse<R extends ApiRoute> = Sent<ApiResponse<R>>;

/** Routes that a payload `T` answers in full. Lets a shared handler name the
 * route it is serving. */
export type RoutesSending<T> = {
  [R in ApiRoute]: [T] extends [SentResponse<R>] ? R : never;
}[ApiRoute];

/** Routes whose answer, or the variant the request selects, reads as `T`.
 * Lets a shared reader name the route it is reading. */
export type RoutesReadAs<T> = {
  [R in ApiRoute]: [Extract<ApiResponse<R>, T>] extends [never] ? never : R;
}[ApiRoute];
