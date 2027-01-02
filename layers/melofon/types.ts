// Structural ports only: hats never import core or its store.
import type { FileMoves, NamingPreview } from '#protocol/admin.ts';
import type { PathfinderRequest } from '@pathfinder/pathfinder';
import type { SettingSchema, SettingValue, TagField } from '#protocol/admin.ts';
import type { JsonValue } from '#protocol/types.ts';
import type { PlaybackState } from './playback-state.ts';
import type { CleanupSuggestionsResponse } from '#protocol/cleanup.ts';

export type HatRequest = PathfinderRequest<Record<string, string>>;
type PageWindow = { offset: number; limit: number };
type PageRows<T> = { rows: T[]; total: number };
export type PersonalKind = 'song' | 'album' | 'artist';
export type PersonalTargets = Partial<Record<`${PersonalKind}s`, string[]>>;
export type AnnotationFacts = {
  starredAtMs: number | null;
  rating: number | null;
};
export type PlayFacts = { playCount: number; lastPlayedMs: number | null };
export interface SongBookmark {
  trackId: string;
  positionMs: number;
  comment: string | null;
  createdAtMs: number;
  changedAtMs: number;
  song: SongRow;
}
export interface PersonalFilter {
  userId: string;
  isStarred?: boolean;
  minRating?: number;
}
export interface LibraryNaming {
  enabled: boolean;
  template: string;
}
export interface Proposal {
  id: string;
  entityType: 'album' | 'song' | 'artist';
  entityId: string;
  kind: 'cover' | 'fields' | 'lyrics' | 'path';
  state: 'open' | 'accepted' | 'rejected' | 'edited';
  source: string;
  confidence: 'strong' | 'medium' | 'low' | null;
  libraryId: string | null;
  origin: string;
  imageHash: string;
  imageExt: string;
  details: Record<string, JsonValue>;
  foundAtMs: number;
  decidedAtMs: number | null;
  publication: {
    state: 'none' | 'pending' | 'failed';
    error: { code: string; message: string } | null;
    attempts: number;
    updatedAtMs: number | null;
  };
  files: {
    songCount: number;
    changedCount: number;
    refused: { songId: string; title: string; code: string; message: string }[];
    waitingCount: number;
  } | null;
  refusal: { code: string; message: string } | null;
  /** Only where one proposal is viewed. */
  forecast?: {
    songCount: number;
    refused: { songId: string; title: string; code: string; message: string }[];
  } | null;
}
export type ProposalFilters =
  & Partial<Pick<Proposal, 'state' | 'kind' | 'entityType' | 'entityId'>>
  & { refused?: boolean; decidedFromMs?: number; decidedToMs?: number };
export type ArtworkRef = {
  kind: 'song' | 'album' | 'artist' | 'playlist' | 'podcast' | 'radio';
  id: string;
};
export interface StationInput {
  name: string;
  streamUrl: string;
  homePageUrl: string | null;
}
export interface StationRow extends StationInput {
  id: string;
  createdAtMs: number;
  updatedAtMs: number;
}
export type StationResult = StationRow | {
  invalid: string;
  field: keyof StationInput;
};
export interface PodcastChannel {
  id: string;
  feedUrl: string;
  title: string | null;
  description: string | null;
  status: 'new' | 'completed' | 'error';
  lastRefreshMs: number | null;
}
export interface PodcastEpisode {
  id: string;
  channelId: string;
  title: string | null;
  description: string | null;
  publishDate: string | null;
  duration: number | null;
  status: 'new' | 'downloading' | 'completed' | 'error' | 'deleted' | 'skipped';
  /** Present while a playable copy exists, whatever the status. */
  streamId?: string;
}
export interface PodcastProgress {
  positionMs: number;
  isPlayed: boolean;
  changedAtMs: number;
}
export type ShareKind = 'song' | 'album' | 'playlist' | 'artist';
export interface ShareRow {
  id: string;
  ownerId: string;
  owner: string;
  resourceType: ShareKind;
  resourceIds: string[];
  description: string;
  expiresAtMs: number | null;
  downloadable: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  lastVisitedAtMs: number | null;
  visitCount: number;
}
export interface ShareChanges {
  description?: string;
  expiresAtMs?: number | null;
  downloadable?: boolean;
}
export interface ArtworkDescriptor {
  sourceHash: string;
  version: string;
  sourceKind:
    | 'embedded'
    | 'album-file'
    | 'album-candidate'
    | 'artist-photo'
    | 'playlist'
    | 'podcast'
    | 'radio-upload'
    | 'radio-stream'
    | 'radio-name';
  width: number | null;
  height: number | null;
  mime: string;
  thumbHash?: string | null;
  dominantColor?: string | null;
}
export type ArtworkDescription = { kind: 'unknown' | 'missing' } | {
  kind: 'image';
  descriptor: ArtworkDescriptor;
};
export type ArtworkSnapshot = { kind: 'unknown' } | { kind: 'missing' } | {
  kind: 'image';
  descriptor: ArtworkDescriptor;
  bytes: Uint8Array;
};
export type ArtworkPixels = { kind: 'unknown' | 'unavailable' } | {
  kind: 'pixels';
  descriptor: ArtworkDescriptor;
  width: number;
  height: number;
  rgba: Uint8Array;
};
export interface User {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  role: 'admin' | 'user';
  createdAt: string;
  lastLoginAt: string | null;
  lastAccessAt: string | null;
}
export interface Session {
  id: string;
  userId: string;
  deviceName: string;
  userAgent: string;
  createdAt: string;
  lastUsedAt: string;
}
export interface PlaybackCapabilities {
  name: string;
  platform: string;
  maxAudioBitrate?: number;
  maxTranscodingAudioBitrate?: number;
  directPlayProfiles?: {
    containers: string[];
    audioCodecs: string[];
    protocols: ('http' | 'hls')[];
    maxAudioChannels?: number;
  }[];
  transcodingProfiles?: {
    container: string;
    audioCodec: string;
    protocol: 'http' | 'hls';
    maxAudioChannels?: number;
  }[];
  codecProfiles?: {
    type: 'AudioCodec';
    name: string;
    limitations?: {
      name:
        | 'audioChannels'
        | 'audioBitrate'
        | 'audioProfile'
        | 'audioSamplerate'
        | 'audioBitdepth';
      comparison:
        | 'Equals'
        | 'NotEquals'
        | 'LessThanEqual'
        | 'GreaterThanEqual';
      values: string[];
      required: boolean;
    }[];
  }[];
}
export interface Hat {
  name: string;
  state: 'found' | 'loaded' | 'active' | 'failed';
  active: boolean;
  pendingRestart: boolean;
  setup: boolean;
  errors: { phase: string; code: string; message: string; file?: string }[];
  mounts: { folder: string; prefix: string }[];
  ports: { claimed: number[]; actual: number[] };
  settings: string[];
}
export interface HatContext {
  meta: {
    jsonMaxBytesSetting?: string;
    allowEmptyJsonBody?: boolean;
    rawBody?: boolean;
  };
  app: {
    cfg: { dataDir?: string };
    annotation: {
      current(userId: string, ids: PersonalTargets): Promise<{
        annotations: Record<string, AnnotationFacts>;
        plays: Record<`${PersonalKind}s`, Record<string, PlayFacts>>;
      }>;
      revision(userId: string): Promise<string>;
      changeForUser(
        userId: string,
        type: PersonalKind,
        targetId: string,
        change: { isStarred: boolean } | { rating: number | null },
      ): Promise<{ annotation: AnnotationFacts; play: PlayFacts } | null>;
    };
    bookmarks: {
      page(
        userId: string,
        pageWindow: PageWindow,
      ): Promise<PageRows<SongBookmark>>;
      setForUser(
        userId: string,
        trackId: string,
        positionMs: number,
        comment: string | null,
      ): Promise<SongBookmark | null>;
      removeForUser(userId: string, trackId: string): Promise<boolean>;
    };
    podcastProgress: {
      get(userId: string, episodeId: string): Promise<PodcastProgress | null>;
      getMany(
        userId: string,
        episodeIds: string[],
      ): Promise<Record<string, PodcastProgress>>;
      patch(
        userId: string,
        episodeId: string,
        patch: { positionMs: number } | { isPlayed: boolean },
      ): Promise<PodcastProgress | null>;
    };
    speakers: {
      list(options?: { includeIgnored?: boolean }): SpeakerListEntry[];
      get(
        id: string,
        options?: { includeIgnored?: boolean },
      ): SpeakerListEntry | null;
      ignore(id: string): Promise<SpeakerListEntry>;
      unignore(id: string): Promise<void>;
      add(input: unknown, source?: Source): Promise<SpeakerView>;
      adopt(id: string): Promise<SpeakerView>;
      retry(id: string): Promise<SpeakerView>;
      setPassword(
        id: string,
        input: unknown,
      ): Promise<{ passwordSet: boolean }>;
      clearPassword(id: string): Promise<{ passwordSet: boolean }>;
      pair(id: string, input: unknown): Promise<SpeakerPairingView>;
      cancelPairing(id: string): Promise<void>;
      submitPin(id: string, input: unknown): Promise<SpeakerPairingView>;
      forget(id: string, source?: Source): Promise<void>;
      setVolume(
        id: string,
        volume: number,
        source?: Source,
      ): Promise<SpeakerView>;
      configure(
        id: string,
        input: unknown,
        source?: Source,
      ): Promise<SpeakerView>;
    };
    radio: {
      page(pageWindow: PageWindow): Promise<PageRows<StationRow>>;
      get(id: string): Promise<StationRow | null>;
      create(input: StationInput): Promise<StationResult>;
      patch(
        id: string,
        changes: Partial<StationInput>,
      ): Promise<StationResult | null>;
      delete(id: string): Promise<boolean>;
      artworkMaxBytes(): Promise<number>;
      putArtwork(id: string, bytes: Uint8Array): Promise<
        { ok: true } | { invalid: 'too_large' | 'invalid_image' } | null
      >;
      removeArtwork(id: string): Promise<boolean>;
    };
    radioRelay: {
      open(
        id: string,
        userId: string,
        sessionId: string,
        signal: AbortSignal,
      ): Promise<
        | { contentType: string; body: ReadableStream<Uint8Array> }
        | {
          error:
            | 'not_found'
            | 'unauthenticated'
            | 'source_unavailable'
            | 'too_many_streams';
        }
      >;
    };
    podcasts: {
      channels(): Promise<PodcastChannel[]>;
      addChannel(url: string): Promise<PodcastChannel>;
      deleteChannel(id: string): Promise<boolean>;
      requestRefresh(id?: string): Promise<boolean>;
      download(id: string): Promise<PodcastEpisode | null>;
      deleteEpisode(id: string): Promise<boolean>;
      episodePage(
        id: string,
        pageWindow: PageWindow,
      ): Promise<PageRows<PodcastEpisode> | null>;
      episode(id: string): Promise<PodcastEpisode | null>;
      /** Leases the copy; the caller or the stream service releases it. */
      fileSource(streamId: string): Promise<
        { path: string; isVideo: boolean; release(): Promise<void> } | null
      >;
    };
    shares: {
      enabled(): Promise<boolean>;
      publicUrl(): Promise<string>;
      page(caller: string, pageWindow: PageWindow): Promise<PageRows<ShareRow>>;
      get(caller: string, id: string): Promise<ShareRow | null>;
      create(
        caller: string,
        ids: string[],
        options: ShareChanges & { kind: Exclude<ShareKind, 'artist'> },
      ): Promise<ShareRow | 'disabled' | null | { invalid: string }>;
      update(
        caller: string,
        id: string,
        options: ShareChanges,
      ): Promise<ShareRow | 'forbidden' | null | { invalid: string }>;
      delete(caller: string, id: string): Promise<boolean | 'forbidden'>;
    };
    hatData: {
      get(key: string): Promise<{ kind: string; value: unknown } | null>;
      put(key: string, record: { kind: 'data'; value: unknown }): Promise<void>;
    };
    artwork: {
      pixels(
        ref: ArtworkRef,
        options: { username?: string; size: number },
      ): Promise<ArtworkPixels>;
      describe(
        ref: ArtworkRef,
        options?: { username?: string },
      ): Promise<ArtworkDescription>;
      describePage(
        refs: readonly ArtworkRef[],
        options?: { username?: string },
      ): Promise<ArtworkDescription[]>;
      lastKnown(refs: readonly ArtworkRef[]): Promise<ArtworkDescription[]>;
      snapshot(
        ref: ArtworkRef,
        options?: { username?: string },
      ): Promise<ArtworkSnapshot>;
      get(
        ref: string | ArtworkRef,
        options?: { username?: string; size?: number },
      ): Promise<
        { kind: 'unknown' } | { kind: 'placeholder'; response: Response } | {
          kind: 'image';
          descriptor: ArtworkDescriptor;
          rendition: 'original' | 'resized' | 'fallback';
          response: Response;
        }
      >;
    };
    media: {
      hls(
        path: string,
        root: string,
        options?: HlsOptions,
        wait?: { signal?: AbortSignal },
      ): Promise<HlsView | null>;
      hlsSegmentSignal(requestSignal: AbortSignal): AbortSignal;
      hlsRenditions(
        path: string,
        root: string,
        options: HlsOptions[],
      ): Promise<HlsView[] | null>;
    };
    publicAddress: {
      prefix(): Promise<string>;
      full(request: Request, path: string): Promise<string>;
      acceptsOrigin(request: Request, origin: string): Promise<boolean>;
      secure(request: Request): Promise<boolean>;
    };
    clientQueue: {
      getByUserId(id: string): Promise<SavedQueueSnapshot>;
      saveByUserId(id: string, queue: {
        trackIds: string[];
        currentIndex?: number;
        positionMs?: number;
        changedBy?: string;
        expectedVersion?: number;
      }): Promise<SavedQueueSnapshot>;
    };
    plugins: {
      list(caller: string): Promise<{ plugins: Plugin[] }>;
      get(caller: string, id: string): Promise<PluginDetail>;
      change(caller: string, id: string, input: unknown): Promise<PluginDetail>;
    };
    decisions: {
      page(options: PageWindow & ProposalFilters): Promise<PageRows<Proposal>>;
      get(id: string): Promise<Proposal>;
      view(id: string): Promise<Proposal>;
      hasImage(proposal: Proposal): Promise<boolean>;
      openImage(proposal: Proposal): Promise<
        { file: Deno.FsFile; size: number; contentType: string } | null
      >;
      accept(
        id: string,
        selection: {
          lyricsEntries?: number[];
          fields?: TagField[];
          otherAccess?: boolean;
        },
      ): Promise<
        Proposal
      >;
      revert(id: string, otherAccess?: boolean): Promise<Proposal>;
      reject(id: string): Promise<Proposal>;
    };
    preferences: {
      get(userId: string): Promise<Preferences>;
      change(
        userId: string,
        preferences: unknown,
        revisions?: unknown,
      ): Promise<Preferences>;
    };
    server: {
      get(caller: string): Promise<{
        version: string;
        startedAt: string;
        uptimeMs: number;
        listens?: {
          hostname: string;
          port: number;
          kind: 'default' | 'extra';
          hats: string[];
        }[];
        hats?: { active: string[]; failed: string[]; restartRequired: boolean };
        warnings?: { code: string; message: string }[];
      }>;
      log(caller: string, query: LogQuery): Promise<LogPage>;
      logText(caller: string): Promise<string>;
      clearLog(caller: string): Promise<void>;
    };
    notify: {
      readonly bootId: string;
      subscribe(
        fn: (
          names: string[],
          ids: Record<string, string[]> | undefined,
          audience: 'all' | 'admins' | { userId: string },
        ) => void,
      ): () => void;
    };
    playback: {
      nowPlayingView(): Promise<NowPlayingViewRow[]>;
      reportSessionPlayback(report: SessionPlaybackReport): Promise<boolean>;
    };
    players: {
      list(): PlayerRow[];
      get(id: number): PlayerPlayback;
      create(name: string): Promise<PlayerRow>;
      patch(id: number, changes: {
        name?: string;
        repeat?: 'off' | 'all' | 'single';
        consume?: boolean;
        shuffle?: boolean;
        crossfadeMs?: unknown;
      }, source?: Source): Promise<void>;
      delete(id: number): Promise<void>;
      setDefault(id: number): Promise<void>;
      members(id: number): { id: string; name: string; linked?: boolean }[];
      join(
        id: number,
        speakerId: string,
        source?: Source,
        expectedOwner?: number | null,
      ): Promise<void>;
      leave(id: number, speakerId: string, source?: Source): Promise<void>;
      setLinked(
        id: number,
        speakerId: string,
        linked: boolean,
        source?: Source,
      ): Promise<void>;
      copyQueue(id: number, targetId: number, options: {
        mode: 'replace' | 'add';
        where?: 'end' | 'next' | { position: number };
        startPlaying?: boolean;
        expectedVersion?: number;
      }, source?: Source): Promise<void>;
    };
    stream: {
      file(
        request: Request,
        file: { path: string; isVideo: boolean },
        options?: { id3v23?: boolean },
      ): Promise<Response>;
      session(
        request: Request,
        file: { path: string; isVideo: boolean; release?(): Promise<void> },
        caller: string,
        sessionId: string,
        options?: {
          format?: string;
          maxBitRateKbps?: number;
          timeOffset?: number;
        },
      ): Promise<Response>;
    };
    zip: {
      stream(
        entries: { name: string; path: string; songId?: string }[],
        options?: { id3v23?: boolean; signal?: AbortSignal },
      ): { stream: ReadableStream<Uint8Array>; completion: Promise<void> };
    };
    ownResponseBody(
      stream: ReadableStream<Uint8Array>,
      cleanup: () => Promise<void>,
      signal: AbortSignal,
    ): { stream: ReadableStream<Uint8Array> };
    libraries: {
      stats(id: string): Promise<LibraryStats | null>;
      list(): Promise<Library[]>;
      snapshot(): Promise<{ libraries: Library[]; revision: string }>;
      add(name: string, path: string, source?: Source): Promise<Library>;
      update(
        id: string,
        input: { name?: string; path?: string },
        source?: Source,
      ): Promise<Library>;
      remove(id: string, source?: Source): Promise<boolean>;
    };
    tidyFiles: {
      settings(libraryId: string): Promise<LibraryNaming>;
      change(
        libraryId: string,
        change: Partial<LibraryNaming>,
      ): Promise<LibraryNaming>;
      preview(
        libraryId: string,
        template: string,
      ): Promise<NamingPreview>;
      progress(): Promise<{
        total: number;
        done: number;
        waitingFor: FileMoves['waitingFor'];
      }>;
      stop(): Promise<number>;
    };
    libraryUpload: {
      put(input: {
        libraryId: string;
        path: string;
        body: ReadableStream<Uint8Array> | null;
        contentLength?: string | null;
        contentDigest?: string | null;
        signal?: AbortSignal;
      }): Promise<{
        created: boolean;
        file: {
          libraryId: string;
          path: string;
          sizeBytes: number;
          sha256: string;
        };
      }>;
    };
    cleanupFiles: {
      suggestions(input: unknown):
        | CleanupSuggestionsResponse
        | Promise<CleanupSuggestionsResponse>;
      /** Refuses an unsafe or unsupported name before anything else is read. */
      validateName(name: string | null): string;
      file(input: {
        name: string;
        changes: unknown;
        body: ReadableStream<Uint8Array> | null;
        contentLength?: string | null;
        contentDigest?: string | null;
        signal?: AbortSignal;
      }): Promise<{
        body: ReadableStream<Uint8Array>;
        sizeBytes: number;
        sha256: string;
        audioUnchanged: true;
      }>;
    };
    folders: {
      browse(options: FolderPageOptions): Promise<{
        folder: FolderRow | null;
        folders: { rows: FolderRow[]; total: number };
        songs: { rows: SongRow[]; total: number };
        revision: string;
      }>;
    };
    playlists: {
      get(
        username: string,
        id: string,
      ): Promise<(PlaylistRow & { trackIds: string[] }) | null>;
      create(
        username: string,
        name: string,
        trackIds: string[],
        public_?: boolean,
        comment?: string | null,
      ): Promise<PlaylistRow>;
      update(
        username: string,
        id: string,
        input: {
          name?: string;
          comment?: string | null;
          public?: boolean;
          addTrackIds?: string[];
          removeAtPositions?: number[];
          expectedVersion?: number;
        },
        access?: 'ownerOrAdmin',
      ): Promise<PlaylistRow | 'forbidden' | null>;
      setTracks(
        username: string,
        id: string,
        trackIds: string[],
        public_?: boolean,
        access?: 'ownerOrAdmin',
        expectedVersion?: number,
      ): Promise<PlaylistRow | 'forbidden' | null>;
      delete(
        username: string,
        id: string,
        expectedVersion?: number,
      ): Promise<boolean | 'forbidden'>;
      page(
        username: string,
        pageWindow: PageWindow,
      ): Promise<PageRows<PlaylistRow> | null>;
      summary(username: string, id: string): Promise<PlaylistRow | null>;
      songPage(
        username: string,
        id: string,
        pageWindow: PageWindow,
      ): Promise<(PageRows<SongRow> & { version: number }) | null>;
      containingSong(
        username: string,
        songId: string,
        options: PlaylistPageOptions,
      ): Promise<PageRows<PlaylistRow> | null>;
    };
    reference: {
      radio(
        id: string,
        count: number,
        username: string,
        options?: { type?: 'song' | 'album' | 'artist'; folderId?: string[] },
      ): Promise<string[] | null>;
      get(
        type: 'artist',
        id: string,
        names:
          readonly ('artist.biography' | 'artist.url' | 'artist.id.mbid')[],
      ): Promise<{
        'artist.biography'?: { text: string; language?: string };
        'artist.url'?: { url: string };
        'artist.id.mbid'?: string;
      }>;
      topTracks(
        id: string,
        count: number,
        username: string,
        folderId?: string[],
      ): Promise<string[]>;
      similarArtists(
        id: string,
        count: number,
        presentOnly?: boolean,
        folderId?: string[],
      ): Promise<(
        { present: true; id: string } | {
          present: false;
          name: string;
          mbid?: string;
        }
      )[]>;
    };
    library: {
      artistsPage(opts: ArtistPageOptions): Promise<{
        index?: CatalogIndexEntry[];
        rows: ArtistGroupRow[];
        total: number;
        revision: string;
      }>;
      order(): Promise<{ ignoredArticles: string[]; revision: number }>;
      getArtistSnapshot(ref: ArtistGroupRef, folderId?: string[]): Promise<{
        artist: ArtistGroupRow | null;
        revision: string;
      }>;
      getArtistSongs(ref: ArtistGroupRef): Promise<
        {
          artist: ArtistGroupRow;
          songs: SongRow[];
        } | null
      >;
      artistAlbumsPage(ref: ArtistGroupRef, opts: ArtistPageOptions): Promise<{
        index?: CatalogIndexEntry[];
        artist: ArtistGroupRow | null;
        rows: AlbumRow[];
        total: number;
        revision: string;
      }>;
      albumsPage(opts: AlbumPageOptions): Promise<{
        index?: CatalogIndexEntry[];
        rows: AlbumRow[];
        total: number;
        revision: string;
      }>;
      getAlbumSnapshot(id: string, folderId?: string[]): Promise<{
        detail: { album: AlbumRow; songs: SongRow[] } | null;
        revision: string;
      }>;
      getAlbum(
        id: string,
      ): Promise<{ album: AlbumRow; songs: SongRow[] } | null>;
      getSong(id: string): Promise<SongRow | null>;
      openSong<T>(
        song: { id: string; path: string },
        open: (path: string) => Promise<T | null>,
      ): Promise<T | null>;
      lyricsBySongId(id: string): Promise<LyricsEntry[]>;
      getSongSnapshot(
        id: string,
      ): Promise<{ song: SongRow | null; revision: string }>;
      songsSnapshot(ids: readonly string[]): Promise<{
        rows: SongRow[];
        revision: string;
      }>;
      songsPage(opts: SongPageOptions): Promise<{
        index?: CatalogIndexEntry[];
        rows: SongRow[];
        total: number;
        revision: string;
      }>;
      videosPage(opts: ArtistPageOptions): Promise<{
        rows: SongRow[];
        total: number;
        revision: string;
      }>;
      getVideoSnapshot(id: string, folderId?: string[]): Promise<{
        detail: { song: SongRow; details: VideoDetails | null } | null;
        revision: string;
      }>;
      caption(videoId: string, selection: {
        key: string;
        format: 'srt' | 'vtt';
      }): Promise<{ text: string; format: 'srt' | 'vtt' } | null>;
      searchPages(query: string, opts: SearchPageOptions): Promise<{
        artists: { rows: ArtistGroupRow[]; total: number };
        albums: { rows: AlbumRow[]; total: number };
        songs: { rows: SongRow[]; total: number };
        revision: string;
      }>;
      genresPage(opts: GenrePageOptions): Promise<{
        rows: GenreRow[];
        total: number;
        revision: string;
      }>;
      statistics(folderId?: string[]): Promise<{
        statistics: CatalogStatistics;
        revision: string;
      }>;
    };
    scan: {
      start(): Promise<void>;
      request(
        scope?: {
          libraries?: string[];
          folder?: { libraryId: string; path: string };
          mode?: 'quick' | 'full';
        },
      ): Promise<void>;
      problems(libraryIds?: string[]): Promise<ScanProblems>;
      status(): Promise<ScanStatus>;
    };
    settings: {
      describe(caller: string, key?: string): Promise<Setting[]>;
      change(caller: string, changes: unknown): Promise<Setting[]>;
    };
    hats: {
      list(caller: string): Promise<{ hats: Hat[]; restartRequired: boolean }>;
      rescan(
        caller: string,
      ): Promise<{ hats: Hat[]; restartRequired: boolean }>;
      activate(caller: string, name: string): Promise<Hat>;
      deactivate(caller: string, name: string): Promise<Hat>;
    };
    state: { getTyped(key: string): Promise<unknown> };
    signIn(input: {
      username: string;
      password: string;
      clientAddress: string;
      deviceName: string;
      userAgent: string;
    }): Promise<{ session: Session; key: string }>;
    sessions: {
      playbackCapabilities(
        caller: string,
        sessionId: string,
      ): Promise<PlaybackCapabilities | null>;
      replacePlaybackCapabilities(
        caller: string,
        sessionId: string,
        input: unknown,
      ): Promise<PlaybackCapabilities>;
      authenticate(
        key: string,
        options?: { touch?: boolean },
      ): Promise<{ user: User; sessionId: string } | null>;
      onSessionsEnded(
        fn: (event: {
          userId: string;
          sessionIds: string[];
        }) => void,
      ): () => void;
      list(caller: string, target?: string): Promise<Session[]>;
      revoke(caller: string, id: string): Promise<void>;
      revokeOwn(caller: string, id: string): Promise<void>;
      revokeAll(caller: string, target?: string): Promise<void>;
    };
    users: {
      get(caller: string, target: string): Promise<User>;
      list(caller: string): Promise<User[]>;
      create(caller: string, input: {
        username: string;
        password: string;
        role: 'admin' | 'user';
        displayName?: string | null;
        email?: string | null;
      }): Promise<User>;
      update(caller: string, target: string, input: {
        username?: string;
        displayName?: string | null;
        email?: string | null;
        role?: 'admin' | 'user';
      }): Promise<User>;
      delete(caller: string, target: string): Promise<void>;
      setPassword(
        caller: string,
        target: string,
        input: { current?: string; new: string },
      ): Promise<void>;
      noteAccess(id: string): Promise<void>;
    };
  };
  state: {
    user: User;
    sessionId: string;
    json: Record<string, unknown>;
  };
  miss?: unknown;
}

export interface SessionPlaybackReport {
  userId: string;
  sessionId: string;
  trackId: string;
  /** Positive increasing counter per login, including repeats of a song. */
  run: number;
  /** Nonnegative increasing counter within the run; reuse on retry. */
  sequence: number;
  state: PlaybackState;
  positionMs: number;
  playbackRate: number;
  ignoreScrobble: boolean;
}

export interface SpeakerPairingView {
  state:
    | 'preparing'
    | 'awaiting_pin'
    | 'pairing'
    | 'complete'
    | 'failed'
    | 'cancelled';
  saved: boolean;
  error?: { code: string; message: string };
}

export interface SpeakerView {
  ignored?: true;
  adopted: boolean;
  discovered: boolean;
  id: string;
  name: string;
  protocol: string;
  address?: string;
  port?: number;
  model?: string;
  selected: boolean;
  playerId: number | null;
  linked: boolean;
  volume: number;
  connectionStrategy: 'melofon' | 'owntone' | 'audiostation';
  abilities: {
    volume: boolean;
    seek: boolean;
    pin: boolean;
    password: boolean;
    formats: string[];
  } | null;
  state: {
    connection: 'disconnected' | 'connecting' | 'connected' | 'failed';
    authentication: 'none' | 'password_required' | 'pin_required';
    pairing?: SpeakerPairingView;
    error?: { code: string; message: string };
    preparation: {
      state: 'unresolved' | 'preparing' | 'ready' | 'failed';
      targetRevision: number;
      source?: string;
      expiresAt?: number;
      error?: { code: string; message: string };
    };
  };
}

export type SpeakerListEntry = SpeakerView | {
  id: string;
  ignored: true;
  adopted: false;
  discovered: false;
};

export interface SavedQueue {
  trackIds: string[];
  currentIndex: number;
  positionMs: number;
  changedAtMs: number;
  changedBy: string | null;
}

export interface SavedQueueSnapshot {
  queue: SavedQueue | null;
  version: number;
}

export type NowPlayingViewRow =
  & {
    positionMs: number | null;
    positionAtMs: number | null;
    startedAtMs: number | null;
    reportedAtMs: number;
    state: Exclude<PlaybackState, 'stopped'>;
    playbackRate: number;
  }
  & (
    | { facts: { kind: 'song'; song: SongRow } }
    | {
      reference: { kind: 'episode'; id: string };
      facts: {
        kind: 'episode';
        channelId: string;
        title: string | null;
        /** The podcast's name. */
        artistName: string | null;
        durationMs: number | null;
      };
    }
    | {
      reference: { kind: 'station'; id: string } | { kind: 'url'; url: string };
      facts: {
        kind: 'web';
        title: string | null;
        artistName: string | null;
        durationMs: number | null;
        mode: 'live' | 'finite' | 'unknown';
        seekable: boolean;
        streamTitle: string | null;
      };
    }
  )
  & (
    | {
      kind: 'app';
      userId: string;
      username: string;
      client: string;
      appPlayerId: number;
    }
    | {
      kind: 'server';
      playerId: number;
      playerName: string;
      label: string;
      stoppedAtBookmark?: true;
      commander: { id: string; username: string } | null;
      speakers: { id: string; name: string }[];
    }
  );

export interface PlayerRow {
  id: number;
  name: string;
  isDefault: boolean;
}

interface QueuePreconditions {
  expectedVersion?: number;
  expectedCurrentEntryId?: number | null;
}

type PlayerQueueMoveResult = { entry: PlayerQueueEntry; position: number };

export interface PlayerPlayback {
  queueRemove(
    entryId: number,
    preconditions?: QueuePreconditions,
    source?: Source,
  ): void | Promise<void>;
  queueMove(
    entryId: number,
    destination: number | 'next',
    preconditions?: QueuePreconditions,
    source?: Source,
  ): PlayerQueueMoveResult | Promise<PlayerQueueMoveResult>;
  queueClear(source?: Source, expectedVersion?: number): void;
  queueClearUpcoming(
    source?: Source,
    expectedVersion?: number,
  ): void | Promise<void>;
  queueAddReferences(
    references: PlayerQueueReference[],
    options: {
      where?: 'end' | 'mix' | 'next' | { position: number } | {
        afterEntry: number;
      };
      clear?: boolean;
      startPlaying?: boolean;
      expectedVersion?: number;
    },
    source?: Source,
  ): Promise<PlayerQueueEntry[]>;
  queueView(): { version: number; items: PlayerQueueEntry[] };
  queuePageView(options: {
    view: 'upNext' | 'all';
    offset: number;
    limit: number;
  }): {
    version: number;
    currentEntryId: number | null;
    startIndex: number;
    total: number;
    items: PlayerQueueEntry[];
  };
  play(source?: Source): void | Promise<void>;
  playEntry(entryId: number, source?: Source): void | Promise<void>;
  pause(source?: Source): void | Promise<void>;
  stop(source?: Source): void | Promise<void>;
  next(source?: Source): void | Promise<void>;
  previous(source?: Source): void | Promise<void>;
  restart(source?: Source): void | Promise<void>;
  seek(
    options: { positionMs?: number; seekMs?: number },
    source?: Source,
  ): boolean | Promise<boolean>;
  setRepeat(
    mode: 'off' | 'all' | 'single',
    source?: Source,
  ): void | Promise<void>;
  setConsume(on: boolean, source?: Source): void | Promise<void>;
  setShuffle(on: boolean, source?: Source): void | Promise<void>;
  shuffleMethod(): Promise<'melofon' | 'preshuffle' | 'random'>;
  setCrossfade(ms: number, source?: Source): void | Promise<void>;
  validateCrossfade(ms: unknown): number;
  setVolume(options: { volume: number }, source?: Source): Promise<void>;
  playerView(): {
    state: 'play' | 'pause' | 'stop';
    stoppedAtBookmark?: true;
    repeat: 'off' | 'all' | 'single';
    consume: boolean;
    shuffle: boolean;
    volume: number;
    crossfadeMs: number;
    itemLengthMs: number;
    itemProgressMs: number;
    positionAtMs: number | null;
    playbackRate: number;
    capabilities: { live: boolean; seekable: boolean };
  };
  playerSnapshot(): Promise<ReturnType<PlayerPlayback['playerView']>>;
  serverNowPlayingView():
    | (Extract<NowPlayingViewRow, { kind: 'server' }> & {
      entryId: number;
    })
    | null;
}

export type PlayerQueueReference =
  | { kind: 'song'; id: string }
  | { kind: 'station'; id: string }
  | { kind: 'episode'; id: string }
  | { kind: 'album'; id: string }
  | { kind: 'artist'; id: string }
  | { kind: 'playlist'; id: string }
  | { kind: 'folder'; libraryId: string; path: string }
  | { kind: 'url'; url: string };

export type PlayerQueueEntry =
  & { id: number }
  & (
    | {
      reference: { kind: 'song'; id: string };
      facts: { kind: 'song'; song: SongRow };
    }
    | {
      reference: { kind: 'episode'; id: string };
      facts: Extract<
        NowPlayingViewRow,
        { facts: { kind: 'episode' } }
      >['facts'];
    }
    | {
      reference: { kind: 'station'; id: string } | { kind: 'url'; url: string };
      facts: Extract<NowPlayingViewRow, { facts: { kind: 'web' } }>['facts'];
    }
  );

export interface Setting {
  key: string;
  owner: string;
  category: string;
  schema: SettingSchema;
  default?: SettingValue;
  value?: SettingValue;
  source: 'stored' | 'default';
  revision: number;
  writeOnly: boolean;
  isSet?: boolean;
  invalid?: true;
}
export interface Plugin {
  id: string;
  name: string;
  version?: string;
  origin: 'builtin' | 'override';
  state:
    | 'discovered'
    | 'disabled'
    | 'starting'
    | 'ready'
    | 'failed'
    | 'stopping';
  error?: string;
  capabilities: {
    id: string;
    accepts: string;
    provides: string[];
    requires: string[];
  }[];
  network: {
    requestedHosts: { host: string; reason?: string; ratePerMinute?: number }[];
    approvedHosts: string[];
  };
  settingKeys: string[];
  discovery: 'startup';
}
export interface ScanProblems {
  offset: number;
  limit: number;
  total: number;
  truncated: boolean;
  problems: {
    runId: string;
    libraryId: string;
    path: string;
    kind:
      | 'folder_unreadable'
      | 'root_unavailable'
      | 'tags_unreadable'
      | 'no_streams'
      | 'fingerprint_failed';
    message: string;
  }[];
}
export interface PluginDetail extends Plugin {
  enabled: boolean;
  hosts: string[];
  settings: {
    schema: {
      type: 'object';
      properties: Record<string, SettingSchema>;
    };
    values: Record<string, SettingValue | { isSet: boolean }>;
    revisions: Record<string, number>;
  };
}
export interface Preferences {
  preferences: Record<string, JsonValue>;
  revisions: Record<string, number>;
  defaults: Record<string, JsonValue>;
}
export interface LogQuery {
  after?: number;
  level?: 'debug' | 'info' | 'notice' | 'warn' | 'error' | 'fatal';
  component?: string;
  limit: number;
}

export interface LogPage {
  records: {
    sequence: number;
    time: string;
    level: string;
    component: string;
    event: string;
    message: string;
    fields: Record<string, JsonValue>;
  }[];
  next: number | null;
}

export interface LibraryStats {
  songs: number;
  albums: number;
  artists: number;
  files: number;
  sizeBytes: number;
  durationMs: number;
  problems: number;
  lastScanStartedAt: string;
  lastScanEndedAt: string;
  lastScanMode: 'quick' | 'full';
  available: boolean;
}

export interface Library {
  id: string;
  name: string;
  path: string;
  available: boolean;
}
export interface SongMetadata {
  bitRate: number | null;
  bitDepth: number | null;
  sampleRate: number | null;
  channels: number | null;
  trackGain: number | null;
  trackPeak: number | null;
  albumGain: number | null;
  albumPeak: number | null;
  baseGain: number | null;
  recordingMbid: string | null;
  artistMbid: string | null;
  albumArtistMbid: string | null;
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
  albumMbid: string | null;
  recordLabels: string[];
  releaseTypes: string[];
  releaseDate: string | null;
  originalReleaseDate: string | null;
  compilation: boolean;
  version: string | null;
  albumSortName: string | null;
}
export interface BrowsePageOptions {
  articleRevision?: number;
  ignoredArticles?: string[];
  natural?: boolean;
  sortTags?: boolean;
  descending?: boolean;
  index?: boolean;
  sort: 'name' | 'artist' | 'year' | 'newest' | 'random';
  seed?: string;
  offset: number;
  limit: number;
  folderId?: string[];
  genre?: string;
  fromYear?: number;
  toYear?: number;
  personalFilter?: PersonalFilter;
}
export interface FolderRow {
  libraryId: string;
  path: string;
  name: string;
}
export interface PlaylistPageOptions {
  articleRevision?: number;
  ignoredArticles?: string[];
  offset: number;
  limit: number;
}
export interface PlaylistRow {
  id: string;
  name: string;
  comment: string | null;
  ownerId: string;
  owner: string;
  public: boolean;
  createdAtMs: number;
  changedAtMs: number;
  songCount: number;
  durationMs: number;
  version: number;
}
export interface FolderPageOptions {
  articleRevision?: number;
  libraryId?: string[];
  path?: string;
  ignoredArticles?: string[];
  folders: { offset: number; limit: number };
  songs: { offset: number; limit: number };
}
export interface AlbumPageOptions extends Omit<BrowsePageOptions, 'sort'> {
  sort:
    | BrowsePageOptions['sort']
    | 'frequent'
    | 'recent';
  username?: string;
}
export type SongPageOptions = BrowsePageOptions;
export type ArtistGroupRef =
  | { kind: 'artist'; id: string }
  | { kind: 'various' | 'unknown' };
export interface ArtistGroupRow {
  kind: 'artist' | 'various' | 'unknown';
  id: string | null;
  name: string | null;
  musicBrainzId: string | null;
  sortName: string | null;
  albumCount: number;
}
export interface ArtistPageOptions {
  articleRevision?: number;
  ignoredArticles?: string[];
  natural?: boolean;
  sortTags?: boolean;
  descending?: boolean;
  index?: boolean;
  folderId?: string[];
  offset: number;
  limit: number;
  personalFilter?: PersonalFilter;
}
export type GenrePageOptions =
  & Omit<ArtistPageOptions, 'offset' | 'limit'>
  & Partial<Pick<ArtistPageOptions, 'offset' | 'limit'>>;
export interface SearchPageOptions {
  articleRevision?: number;
  ignoredArticles?: string[];
  natural?: boolean;
  sortTags?: boolean;
  folderId?: string[];
  artists: { offset: number; limit: number };
  albums: { offset: number; limit: number };
  songs: { offset: number; limit: number };
}
export interface CatalogIndexEntry {
  initial: string | null;
  kind: 'text' | 'unknown' | 'various';
  offset: number;
  count: number;
}
export interface GenreRow {
  name: string;
  songCount: number;
  albumCount: number;
}
export interface CatalogStatistics {
  songCount: number;
  videoCount: number;
  durationMs: number;
  albumCount: number;
  artistCount: number;
  browseArtistCount: number;
}
export interface AlbumRow {
  id: string;
  name: string | null;
  artistId: string | null;
  artistName: string | null;
  artistKind: 'tagged' | 'shared' | 'various' | 'unknown';
  folderName: string;
  songCount: number;
  durationMs: number;
  year: number | null;
  createdAtMs: number | null;
  metadata?: {
    musicBrainzId: string | null;
    recordLabels: string[];
    releaseTypes: string[];
    genres: string[];
    moods: string[];
    releaseDate: string | null;
    originalReleaseDate: string | null;
    compilation: boolean;
    version: string | null;
    sortName: string | null;
    explicit: 'explicit' | 'clean' | null;
    discTitles: { disc: number; title: string }[];
  };
}
export interface SongRow {
  id: string;
  path: string;
  libraryId: string | null;
  libraryPath: string | null;
  title: string | null;
  fileName: string;
  albumId: string | null;
  albumName: string | null;
  albumFolderName: string | null;
  artistId: string | null;
  artistName: string | null;
  track: number | null;
  disc: number | null;
  durationMs: number | null;
  size: number | null;
  genre: string | null;
  year: number | null;
  firstSeenMs: number | null;
  isVideo: boolean;
  suffix: string;
  contentType: string;
  metadata?: SongMetadata;
}
export interface MediaTrack {
  index: number;
  codec: string | null;
  language: string | null;
  title: string | null;
  channels?: number;
}
export interface HlsOptions {
  kbps?: number;
  width?: number;
  height?: number;
  audioTrack?: number;
  dimensionField?: 'size' | 'bitRate';
}
export interface HlsView {
  width: number;
  height: number;
  layoutId: string;
  bandwidth: number;
  complete: boolean;
  targetDuration: number;
  segments: { duration: number }[];
  segment(
    index: number,
    signal?: AbortSignal,
    expectedLayout?: string,
  ): Promise<ReadableStream<Uint8Array> | null>;
  release(): Promise<void>;
}
export interface LyricsCue {
  start: number;
  end?: number;
  text: string;
  byteStart: number;
  byteEnd: number;
}
export interface LyricsEntry {
  language: string;
  synced: boolean;
  kind?: 'main' | 'translation' | 'pronunciation';
  agents?: {
    id: string;
    role: 'main' | 'voice' | 'bg' | 'group';
    name?: string;
  }[];
  offset?: number;
  artist?: string;
  title?: string;
  lines: LyricsLine[];
}
export interface LyricsText {
  start?: number;
  end?: number;
  text: string;
}
export interface LyricsVocal extends LyricsText {
  agentId: string;
  cues: LyricsCue[];
}
export interface LyricsLine extends LyricsText {
  cues?: LyricsCue[];
  vocals?: LyricsVocal[];
}
export interface VideoDetails {
  audio: MediaTrack[];
  subtitles: MediaTrack[];
  captions: {
    key: string;
    name: string;
    format: 'srt' | 'vtt';
    stream?: number;
  }[];
}
export interface Source {
  kind: 'http';
  peer?: string;
  userAgent?: string;
  user?: string;
  userId?: string;
  via?: string;
}
export interface ScanScope {
  libraries?: string[];
  folder?: { libraryId: string; path: string };
}
export type ScanSelection = ScanScope & { scopes?: ScanScope[] };
export interface ScanStatus {
  startedAt?: string;
  scanning: boolean;
  count: number;
  folderCount: number;
  lastScanMs: number | null;
  lastScanStartedMs: number | null;
  lastError: string | null;
  queued: { mode: 'quick' | 'full'; scope: ScanSelection } | null;
  phase?: 'walking' | 'reading' | 'publishing';
  mode?: 'quick' | 'full';
  scope?: ScanSelection;
  librariesDone?: number;
  librariesTotal?: number;
  filesSeen?: number;
  filesRead?: number;
  problems?: number;
  elapsedMs?: number;
}
