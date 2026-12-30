import { createContext, useContext } from 'solid-js';
import type { createAdminHats } from '../client/admin-hats.ts';
import type { createAdminFileNames } from '../client/admin-file-names.ts';
import type { createAdminLibraries } from '../client/admin-libraries.ts';
import type { createAdminLog } from '../client/admin-log.ts';
import type { createAdminPlugins } from '../client/admin-plugins.ts';
import type { createAdminProposals } from '../client/admin-proposals.ts';
import type { createAdminSettings } from '../client/admin-settings.ts';
import type { createAdminUsers } from '../client/admin-users.ts';
import type { createBookmarks } from '../client/bookmarks.ts';
import type { Catalog, LibraryScope } from '../client/catalog.ts';
import type { Lyrics } from '../client/lyrics.ts';
import type { Downloads } from '../client/downloads.ts';
import type { Shares } from '../client/shares.ts';
import type { createMediaActions } from '../client/media-actions.ts';
import type { NowPlaying } from '../client/now-playing.ts';
import type { createPlayers } from '../client/players.ts';
import type { Playlists } from '../client/playlists.ts';
import type { createPreferences } from '../client/preferences.ts';
import type { Podcasts } from '../client/podcasts.ts';
import type { createEpisodePlayback } from '../client/episode-playback.ts';
import type { createEpisodeActions } from '../client/episode-actions.ts';
import type { Queue } from '../client/queue.ts';
import type { Radio } from '../client/radio.ts';
import type { Overlay } from '../client/router.ts';
import type { createServerOverview } from '../client/server-overview.ts';
import type { Session } from '../client/session.ts';
import type { createSignIn, ShellRoute } from '../client/shell.ts';
import type { Speakers } from '../client/speakers.ts';
import type { VideoPlayer } from '../client/video-player.ts';
import type { Videos } from '../client/videos.ts';
import type { PlaybackTarget } from '../protocol/playback.ts';
import type {
  ApiFeature,
  Me,
  PlaybackSong,
  RadioStation,
} from '../protocol/types.ts';

export type Management =
  & { opener: HTMLElement | null }
  & (
    | { kind: 'players' }
    | { kind: 'speakers'; speakerId?: string; needsSpeaker?: boolean }
  );

export interface AppBindings {
  session: Pick<
    Session,
    | 'state'
    | 'boot'
    | 'signOut'
    | 'updateProfile'
    | 'changePassword'
    | 'sessions'
    | 'revokeSession'
    | 'revokeAllSessions'
  >;
  signIn: ReturnType<typeof createSignIn>;
  preferences: Pick<
    ReturnType<typeof createPreferences>,
    'state' | 'update' | 'retry'
  >;
  route(): ShellRoute;
  navigate(route: ShellRoute): boolean;
  favoritesAvailable(): boolean;
  account(): Me | null;
  featureAvailable(feature: ApiFeature): boolean;
  adminUsers: ReturnType<typeof createAdminUsers>;
  adminLibraries: ReturnType<typeof createAdminLibraries>;
  adminFileNames: ReturnType<typeof createAdminFileNames>;
  adminSettings: ReturnType<typeof createAdminSettings>;
  adminPlugins: ReturnType<typeof createAdminPlugins>;
  adminProposals: ReturnType<typeof createAdminProposals>;
  adminHats: ReturnType<typeof createAdminHats>;
  adminLog: ReturnType<typeof createAdminLog>;
  serverOverview: ReturnType<typeof createServerOverview>;
  endSession(): void;
  catalog: Catalog;
  playlists: Playlists;
  podcasts: Podcasts;
  episodePlayback: ReturnType<typeof createEpisodePlayback>;
  episodeActions: ReturnType<typeof createEpisodeActions>;
  radio: Radio;
  downloads: Downloads;
  shares: Shares;
  videos: Videos;
  videoPlayer: VideoPlayer;
  mountVideo(id: string, element: HTMLVideoElement): () => void;
  runMediaAction: ReturnType<typeof createMediaActions>['run'];
  players: ReturnType<typeof createPlayers>;
  playback(): PlaybackTarget;
  localPlayback: PlaybackTarget;
  playStation(station: RadioStation): Promise<void>;
  selectPlayback(target: 'local' | 'household', playerId?: string): void;
  bookmarksAvailable(): boolean;
  bookmarks: ReturnType<typeof createBookmarks>;
  household: NowPlaying;
  lyrics: Lyrics;
  queue: Queue;
  speakers: Speakers;
  overlay(): Overlay;
  showOverlay(overlay: Overlay): void;
  management(): Management | null;
  showManagement(request: Management | null): void;
  playing(): PlaybackSong | null;
  source(): string;
  setSource(id: string): void;
  scope(): LibraryScope;
  viewMode(): 'grid' | 'list';
  setViewMode(mode: 'grid' | 'list'): void;
  preferencesReady(): boolean;
  guardNavigation(dirty: () => boolean): () => void;
  confirmDiscard(): boolean;
  now(): number;
  every(ms: number, tick: () => void): () => void;
  notice(): { text: string; retry?: () => Promise<void> } | null;
  setNotice(text: string | null): void;
  reportError(error: unknown): void;
}

export const AppContext = createContext<AppBindings>();

export function useApp(): AppBindings {
  const bindings = useContext(AppContext);
  if (!bindings) throw new Error('Melofon app bindings are missing');
  return bindings;
}
