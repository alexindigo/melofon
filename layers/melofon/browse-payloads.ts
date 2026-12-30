import { posix } from 'node:path';
import type {
  AlbumRow,
  ArtistGroupRef,
  ArtistGroupRow,
  FolderRow,
  HatContext,
  Library,
  MediaTrack,
  PlaylistRow,
  PodcastChannel,
  PodcastEpisode,
  SongMetadata,
  SongRow,
  StationRow,
  VideoDetails,
} from './types.ts';
import type * as wire from '#protocol/types.ts';
import type { Folder, Library as LibraryPayload } from '#protocol/catalog.ts';
import type { Sent } from '#protocol/compatibility.ts';
import type { Video } from '#protocol/video.ts';
import { artworkFacts } from './artwork-facts.ts';
import { episodeStreamUrl, songMediaUrls } from './media-urls.ts';
import { instantMs } from './time.ts';
import { loadPersonal, personalPayload } from './personal.ts';

/** Share one lazy-facts budget and source deduplication across the whole reply. */
export function browseArtwork(
  context: HatContext,
  rows: {
    songs?: SongRow[];
    albums?: AlbumRow[];
    artists?: ArtistGroupRow[];
    episodes?: PodcastEpisode[];
    playlists?: PlaylistRow[];
    stations?: StationRow[];
    podcasts?: PodcastChannel[];
  } = {},
) {
  const artwork = artworkFacts(context, undefined, [
    ...(rows.songs ?? []).map(({ id }) => ({ kind: 'song' as const, id })),
    ...(rows.albums ?? []).map(({ id }) => ({ kind: 'album' as const, id })),
    ...(rows.artists ?? []).flatMap(({ kind, id }) =>
      kind === 'artist' ? [{ kind, id: id! }] : []
    ),
    ...(rows.playlists ?? []).map(({ id }) => ({
      kind: 'playlist' as const,
      id,
    })),
    ...(rows.stations ?? []).map(({ id }) => ({ kind: 'radio' as const, id })),
    ...(rows.podcasts ?? []).map(({ id }) => ({
      kind: 'podcast' as const,
      id,
    })),
    ...(rows.episodes ?? []).map(({ channelId }) => ({
      kind: 'podcast' as const,
      id: channelId,
    })),
  ]);
  let prefix: Promise<string> | undefined;
  let personal: ReturnType<typeof loadPersonal> | undefined;
  let progress:
    | ReturnType<HatContext['app']['podcastProgress']['getMany']>
    | undefined;
  function episodeProgress(episodeId: string) {
    return progress ??= context.app.podcastProgress.getMany(
      context.state.user.id,
      rows.episodes?.map(({ id }) => id) ?? [episodeId],
    );
  }
  function mediaPrefix() {
    return prefix ??= context.app.publicAddress.prefix();
  }
  function personalFacts() {
    return personal ??= loadPersonal(context, {
      songs: rows.songs?.map((song) => song.id),
      albums: rows.albums?.map((album) => album.id),
      artists: rows.artists?.flatMap((artist) =>
        artist.id === null ? [] : [artist.id]
      ),
    });
  }
  async function songPayload(song: SongRow): Promise<Sent<wire.Song>> {
    return {
      ...songDetail(song, await mediaPrefix()),
      personal: (await personalFacts())('song', song.id),
      artwork: await artwork({ kind: 'song', id: song.id }),
    };
  }
  return {
    song: songPayload,
    async album(album: AlbumRow): Promise<Sent<wire.Album>> {
      return {
        ...albumSummary(album),
        personal: (await personalFacts())('album', album.id),
        artwork: await artwork({ kind: 'album', id: album.id }),
      };
    },
    async artist(artist: ArtistGroupRow): Promise<Sent<wire.Artist>> {
      return {
        ...artistSummary(artist),
        personal: artist.id === null
          ? personalPayload()
          : (await personalFacts())('artist', artist.id),
        artwork: artist.kind === 'artist'
          ? await artwork({ kind: 'artist', id: artist.id! })
          : null,
      };
    },
    async video(
      song: SongRow,
      details: VideoDetails | null,
    ): Promise<Sent<Video>> {
      return {
        ...await songPayload(song),
        details: videoFacts(details),
      };
    },
    async playlist(playlist: PlaylistRow): Promise<Sent<wire.Playlist>> {
      return {
        ...playlistSummary(playlist),
        artwork: await artwork({ kind: 'playlist', id: playlist.id }),
      };
    },
    async station(station: StationRow): Promise<Sent<wire.RadioStation>> {
      return {
        id: station.id,
        name: station.name,
        streamUrl: station.streamUrl,
        homePageUrl: station.homePageUrl,
        createdAtMs: station.createdAtMs,
        updatedAtMs: station.updatedAtMs,
        artwork: await artwork({ kind: 'radio', id: station.id }),
      };
    },
    async podcast(channel: PodcastChannel): Promise<Sent<wire.Podcast>> {
      return {
        ...podcastSummary(channel),
        artwork: await artwork({ kind: 'podcast', id: channel.id }),
      };
    },
    async episode(episode: PodcastEpisode): Promise<Sent<wire.Episode>> {
      return {
        ...episodeSummary(episode, await mediaPrefix()),
        progress: (await episodeProgress(episode.id))[episode.id] ?? null,
        artwork: await artwork({ kind: 'podcast', id: episode.channelId }),
      };
    },
  };
}

export function podcastSummary(
  channel: PodcastChannel,
): Omit<Sent<wire.Podcast>, 'artwork'> {
  return {
    id: channel.id,
    feedUrl: channel.feedUrl,
    title: channel.title,
    description: channel.description,
    status: channel.status,
    lastRefreshedAtMs: channel.lastRefreshMs,
  };
}

export function episodeSummary(
  episode: PodcastEpisode,
  prefix: string,
): Omit<Sent<wire.Episode>, 'artwork' | 'progress'> {
  return {
    id: episode.id,
    podcastId: episode.channelId,
    title: episode.title,
    description: episode.description,
    publishedAtMs: instantMs(episode.publishDate),
    durationMs: episode.duration === null
      ? null
      : Math.round(episode.duration * 1000),
    status: episode.status,
    // Not derived from status: an older copy outlives a failed replacement.
    streamUrl: episode.streamId === undefined
      ? null
      : episodeStreamUrl(episode.id, prefix),
  };
}

// Reserved native IDs cannot collide with the catalog's hashed artist IDs.
export function artistReference(id: string): ArtistGroupRef {
  return id === 'various' || id === 'unknown'
    ? { kind: id }
    : { kind: 'artist', id };
}

export function artistSummary(
  artist: ArtistGroupRow,
): Omit<Sent<wire.Artist>, 'artwork' | 'personal'> {
  return {
    id: artist.kind === 'artist' ? artist.id! : artist.kind,
    kind: artist.kind,
    name: artist.name,
    label: artist.name ??
      (artist.kind === 'various' ? '[Various Artists]' : '[Unknown Artist]'),
    musicBrainzId: artist.musicBrainzId,
    sortName: artist.sortName,
    albumCount: artist.albumCount,
  };
}

export function folderSummary(folder: FolderRow): Sent<Folder> {
  return { libraryId: folder.libraryId, path: folder.path, name: folder.name };
}

export function librarySummary(library: Library): Sent<LibraryPayload> {
  return { id: library.id, name: library.name, isAvailable: library.available };
}

export function playlistSummary(
  playlist: PlaylistRow,
): Omit<Sent<wire.Playlist>, 'artwork'> {
  return {
    id: playlist.id,
    name: playlist.name,
    comment: playlist.comment,
    owner: { id: playlist.ownerId, username: playlist.owner },
    isPublic: playlist.public,
    createdAtMs: playlist.createdAtMs,
    updatedAtMs: playlist.changedAtMs,
    songCount: playlist.songCount,
    durationMs: playlist.durationMs,
    version: playlist.version,
  };
}

export function albumSummary(
  album: AlbumRow,
): Omit<Sent<wire.Album>, 'artwork' | 'personal'> {
  const metadata = album.metadata;
  return {
    id: album.id,
    name: album.name,
    label: album.name ?? `[${album.folderName}]`,
    folderName: album.folderName,
    artistId: album.artistId,
    artistName: album.artistName,
    artistKind: album.artistKind,
    artistLabel: album.artistName ??
      (album.artistKind === 'various'
        ? '[Various Artists]'
        : '[Unknown Artist]'),
    songCount: album.songCount,
    durationMs: album.durationMs,
    year: album.year,
    createdAtMs: album.createdAtMs,
    metadata: metadata === undefined ? null : {
      musicBrainzId: metadata.musicBrainzId,
      recordLabels: metadata.recordLabels,
      releaseTypes: metadata.releaseTypes,
      genres: metadata.genres,
      moods: metadata.moods,
      releaseDate: metadata.releaseDate,
      originalReleaseDate: metadata.originalReleaseDate,
      isCompilation: metadata.compilation,
      version: metadata.version,
      sortName: metadata.sortName,
      explicit: metadata.explicit,
      discTitles: metadata.discTitles.map(({ disc, title }) => ({
        disc,
        title,
      })),
    },
  };
}

/** No absolute fallback, including unresolved or mismatched source roots. */
function relativeSongPath(song: SongRow): string | null {
  if (song.libraryPath === null || !posix.isAbsolute(song.libraryPath)) {
    return null;
  }
  if (!posix.isAbsolute(song.path)) return null;
  const path = posix.relative(song.libraryPath, song.path);
  return path === '' || path === '..' || path.startsWith('../') ||
      posix.isAbsolute(path)
    ? null
    : path;
}

// Explicit projection also keeps future internal metadata out of the wire DTO.
function indexedMetadata(metadata: SongMetadata): Sent<wire.SongMetadata> {
  return {
    bitRateKbps: metadata.bitRate,
    bitDepth: metadata.bitDepth,
    sampleRate: metadata.sampleRate,
    channels: metadata.channels,
    trackGain: metadata.trackGain,
    trackPeak: metadata.trackPeak,
    albumGain: metadata.albumGain,
    albumPeak: metadata.albumPeak,
    baseGain: metadata.baseGain,
    recordingMusicBrainzId: metadata.recordingMbid,
    artistMusicBrainzId: metadata.artistMbid,
    albumArtistMusicBrainzId: metadata.albumArtistMbid,
    isrc: metadata.isrc,
    genres: metadata.genres,
    moods: metadata.moods,
    comment: metadata.comment,
    sortTitle: metadata.sortTitle,
    artistSortName: metadata.artistSortName,
    albumArtistSortName: metadata.albumArtistSortName,
    bpm: metadata.bpm,
    explicit: metadata.explicit,
    discSubtitle: metadata.discSubtitle,
    albumMusicBrainzId: metadata.albumMbid,
    recordLabels: metadata.recordLabels,
    releaseTypes: metadata.releaseTypes,
    releaseDate: metadata.releaseDate,
    originalReleaseDate: metadata.originalReleaseDate,
    isCompilation: metadata.compilation,
    version: metadata.version,
    albumSortName: metadata.albumSortName,
  };
}

export function songDetail(
  song: SongRow,
  prefix: string,
): Omit<Sent<wire.Song>, 'artwork' | 'personal'> {
  return {
    id: song.id,
    libraryId: song.libraryId,
    path: relativeSongPath(song),
    title: song.title,
    fileName: song.fileName,
    label: song.title ?? `[${song.fileName.replaceAll('_', ' ')}]`,
    albumId: song.albumId,
    albumName: song.albumName,
    albumFolderName: song.albumFolderName,
    albumLabel: song.albumName ??
      (song.albumFolderName === null ? null : `[${song.albumFolderName}]`),
    artistId: song.artistId,
    artistName: song.artistName,
    artistLabel: song.artistName ?? '[Unknown Artist]',
    track: song.track,
    disc: song.disc,
    durationMs: song.durationMs,
    sizeBytes: song.size,
    genre: song.genre,
    year: song.year,
    firstSeenMs: song.firstSeenMs,
    isVideo: song.isVideo,
    ...songMediaUrls(song.id, song.isVideo, prefix),
    suffix: song.suffix,
    contentType: song.contentType,
    metadata: song.metadata === undefined
      ? null
      : indexedMetadata(song.metadata),
  };
}

function mediaTrack(track: MediaTrack) {
  return {
    index: track.index,
    codec: track.codec,
    language: track.language,
    title: track.title,
    channels: track.channels ?? null,
  };
}

/** One safe projection for browse details and playback discovery. */
export function videoFacts(
  details: VideoDetails | null,
): Sent<Video['details']> {
  return details === null ? null : {
    audio: details.audio.map(mediaTrack),
    subtitles: details.subtitles.map(mediaTrack),
    // Caption paths are internal resolution facts, never native payloads.
    captions: details.captions.map((caption) => ({
      key: caption.key,
      name: caption.name,
      format: caption.format,
      stream: caption.stream ?? null,
    })),
  };
}
