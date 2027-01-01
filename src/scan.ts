// The scan owns catalog rebuilds and retained file identity. Song ids are
// assigned once, then resolved before rebuilding files so user state follows
// unambiguous external moves. All identity/catalog writes share one transaction.
import { type AlbumInput, groupAlbums, stableId } from './albums.ts';
import { type AudioFingerprint, createMedia, type Media } from './media.ts';
import type { Store } from './store/index.ts';
import type {
  CatalogEvent as EventIn,
  CatalogFile as FileIn,
  CatalogFileStat as FileStat,
  CatalogIdentity as IdentityRow,
} from './store/catalog.ts';
import { type Notify, proposalNews } from './notify.ts';
import type { CatalogChanges, PictureFile } from './store/catalog-changes.ts';
import { type Log, scopedLog } from './logging.ts';
import {
  embeddedPictures as picturesFromMetadata,
  imageExtension,
  imageHash,
  isArtistFile,
  isCoverFile,
  libraryImagesWritable,
  listArtistImages,
  pictureSignature,
} from './images.ts';
import type { ArtistFolder } from './store/artist-folders.ts';
import type { LocalVersion } from './store/candidates.ts';
import { createLyrics, type Lyrics, type LyricsSource } from './lyrics.ts';
import {
  albumMetadata,
  artistMusicBrainzIds,
  artistSortNames,
  metadataFromTags,
  type SongMetadata,
} from './metadata.ts';
import { createState, type State } from './state.ts';
import { type VideoDetails, videoDetails } from './video.ts';
import { trackDetailsFromTags } from './music-credits.ts';
import { LibrarySourcesChanged } from './library-errors.ts';
import { dirname, join, relative } from 'node:path';
import {
  acquire,
  AcquisitionError,
  isCancelled,
  isReadFailure,
} from './acquisition.ts';
import {
  completeScanCoverage,
  covered,
  coversLibraries,
  currentScanScopes,
  currentSelection,
  excluded,
  mergeScanScopes,
  type ScanCoverage,
  type ScanScope,
  type ScanSelection,
  scanTargets,
  validateScanScope,
} from './scan-scope.ts';
import type {
  LastScan,
  ScanMode,
  ScanProblem,
  ScanProblemKind,
} from './store/scan.ts';
import type { LibraryFilter } from './store/catalog-sql.ts';
import { LibraryError } from './library-errors.ts';
import { createGoneCheck } from './gone-files.ts';
import { createOperationScope, isStop } from './operations.ts';
import type { Relocations } from './relocate.ts';
import { createTurn, type Turn } from './turn.ts';
import {
  CleanupAcquisitionError,
  createCleanup,
  textTagsFromMetadata,
} from './cleanup.ts';
import type { TextTags } from './cleanup-rules.ts';
import {
  FieldPublicationUnreadableError,
  settleFieldPublication,
} from './field-fixes.ts';
import { tagWriterVersion } from './tag-refusal.ts';
import type { SaveCheck } from './save-check.ts';
import { createTurns } from './turns.ts';
import {
  createTagReader,
  declareTagSettings,
  type TagReader,
} from './scan-tags.ts';
import {
  listFolderNow,
  openLibraryFile,
  readLibraryFile,
  statLibraryFile,
} from './library-files.ts';

const AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.flac',
  '.m4a',
  '.ogg',
  '.opus',
  '.wav',
]);

// Music videos live in the same sources as audio.
const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mkv',
  '.webm',
  '.m4v',
]);

export interface ScanCounts {
  files: number;
  skipped: number;
  skippedByKind: Record<ScanProblemKind, number>;
  artists: number;
  albums: number;
}

interface ArtistIn {
  id: string;
  name: string;
}

function pathKey(libraryId: string, rel: string): string {
  return JSON.stringify([libraryId, rel]);
}

function statKey(stat: FileStat): string | null {
  const fields = [stat.dev, stat.ino, stat.size, stat.mtime_ms];
  return fields.some((n) => n === null) ? null : fields.join('/');
}

/** Albums whose folders are looked up in one slot. */
const OBSERVED_ALBUMS = 500;
type LocalVersions = { id: string; versions: LocalVersion[] };
/** Songs whose tags are checked before others get their turn: about 10 ms if
 * their titles have accents. */
const CHECKED_SONGS = 20;

/** This is the scan's single tag/probe cache decision, also used to decide
 * whether cleanup needs a new exact observation. Missing facts never hit. */
export function scanFileFactsReusable(
  mode: ScanMode,
  stat: FileStat,
  old: FileIn | undefined,
): boolean {
  const key = statKey(stat);
  return mode === 'quick' && key !== null && !!old?.scanFacts &&
    statKey(old.stat) === key;
}

type ScanFacts = NonNullable<FileIn['scanFacts']>;

/** What a scan keeps of the lyrics it found for a file. */
export function lyricsFacts(
  found: LyricsSource[],
  lyricsBytes: number,
): Pick<ScanFacts, 'embeddedLyrics' | 'lyricsBytes'> {
  return {
    embeddedLyrics: found.filter(({ origin }) => origin === 'embedded'),
    lyricsBytes,
  };
}

/** Embedded lyrics read before, unless another limit decides now which of them
 * are read at all. */
export function reusableLyrics(
  { embeddedLyrics, lyricsBytes }: ScanFacts,
  limit: number,
): LyricsSource[] | undefined {
  return (lyricsBytes ?? limit) === limit ? embeddedLyrics : undefined;
}

/** Only successful acquisition for the complete current signature is reusable. */
export function fingerprintCacheHit(
  stat: FileStat,
  evidence: IdentityRow | undefined,
): boolean {
  const key = statKey(stat);
  return key !== null && evidence?.fingerprint_scanned === true &&
    statKey(evidence) === key;
}

function extOf(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx === -1 ? '' : name.slice(idx).toLowerCase();
}

/** The upload and scanner share one supported-extension boundary. */
export function scannerSupportsMedia(path: string): boolean {
  return AUDIO_EXTENSIONS.has(extOf(path)) || VIDEO_EXTENSIONS.has(extOf(path));
}

async function* walkMedia(
  root: string,
  unreadable: (path: string, error: unknown) => void,
  dir: string = root,
  signal?: AbortSignal,
): AsyncGenerator<{ abs: string; rel: string }> {
  signal?.throwIfAborted();
  // Catch only directory acquisition, never a consumer's file processing.
  // Buffer before yielding so partial reads cannot invalidate emitted coverage.
  const entries: Deno.DirEntry[] = [];
  try {
    entries.push(...await listFolderNow(dir));
  } catch (error) {
    unreadable(relative(root, dir), error);
    return;
  }
  for (const entry of entries) {
    signal?.throwIfAborted();
    const abs = join(dir, entry.name);
    if (entry.isDirectory) {
      if (!entry.name.startsWith('.')) {
        yield* walkMedia(root, unreadable, abs, signal);
      }
    } else if (
      entry.isFile &&
      (scannerSupportsMedia(entry.name) || isCoverFile(entry.name) ||
        isArtistFile(entry.name))
    ) {
      // Anchor at the source root, not the recursion dir: same-named files
      // in different subdirectories must not share an identity path.
      yield { abs, rel: relative(root, abs) };
    }
  }
}

export async function scanLibrary(
  store: Store,
  media?: Media,
  log: Log = scopedLog('scan'),
  lyrics: Lyrics = createLyrics(store),
  options: {
    state?: State;
    tagReader?: TagReader;
    scope?: ScanScope;
    selection?: ScanSelection;
    mode?: ScanMode;
    startedAt?: string;
    progress?: (progress: ScanProgress) => void;
    /** Catalog and its scan record committed, before candidate acquisition. */
    published?: (publication: CatalogPublication) => void | Promise<void>;
    notify?: Notify;
    signal?: AbortSignal;
    saveCheck?: Pick<SaveCheck, 'ask'>;
    /** Files whose move could not be finished. They may have two names now, so
     * the catalog keeps what it knows of them. */
    leave?: readonly { library: string; path: string }[];
  } = {},
): Promise<ScanCounts> {
  const check = () => options.signal?.throwIfAborted();
  check();
  using tagReader = options.tagReader ??
    createTagReader(options.state ?? createState(store));
  let media_: Media | undefined = media;
  const fallbackMedia = () => (media_ ??= createMedia());
  const sources = await store.catalog.forWriting.listLibraries();
  const selected: ScanSelection = options.selection ?? options.scope ?? {};
  const scope = await currentSelection(selected, sources);
  const mode = options.mode ?? 'full';
  const cleanup = createCleanup(store, options.state ?? createState(store), {
    saveCheck: options.saveCheck,
  });
  const rereadFiles = new Set<FileIn>();
  const startedAt = options.startedAt ?? new Date().toISOString();
  const targets = scanTargets(scope, sources);
  const coverage: ScanCoverage = {
    libraries: [...new Set(targets.map((t) => t.library))],
    targets,
    excluded: [...options.leave ?? []],
  };
  const left = new Set(
    options.leave?.map(({ library, path }) => pathKey(library, path)),
  );
  const progress: ScanProgress = {
    phase: 'walking',
    mode,
    scope,
    librariesDone: 0,
    librariesTotal: coverage.libraries.length,
    filesSeen: 0,
    filesRead: 0,
    problems: 0,
    startedAt,
    elapsedMs: 0,
  };
  const report = (phase = progress.phase) => {
    check();
    progress.phase = phase;
    progress.elapsedMs = Date.now() - Date.parse(startedAt);
    options.progress?.({ ...progress });
  };
  report();
  // Asked at once they take their turns in the store one right after the other,
  // so that no write comes between them.
  const [oldFiles, retained, retainedAlbums] = await Promise.all([
    store.catalog.scanFilesSnapshot(),
    store.catalog.identitySnapshot(),
    store.catalog.albumIdentitySnapshot(),
  ]);
  const oldByPath = new Map(
    oldFiles.map((f) => [pathKey(f.libraryId, f.rel), f]),
  );
  const runId = crypto.randomUUID();
  const problems: ScanProblem[] = [];
  const availability: { id: string; available: boolean }[] = [];
  const skippedByKind: Record<ScanProblemKind, number> = {
    folder_unreadable: 0,
    root_unavailable: 0,
    tags_unreadable: 0,
    no_streams: 0,
    fingerprint_failed: 0,
  };
  const problem = (
    libraryId: string,
    path: string,
    kind: ScanProblemKind,
    error: unknown,
  ) => {
    problems.push({
      runId,
      libraryId,
      path,
      kind,
      message: error instanceof Error ? error.message : String(error),
    });
    skippedByKind[kind]++;
    progress.problems++;
    report();
    if (kind !== 'fingerprint_failed') {
      coverage.excluded.push({ library: libraryId, path });
    }
  };
  // Read-only preparation: previous rows remain unchanged until the transaction.
  const byId = new Map(retained.map((row) => [row.id, row]));
  const byPath = new Map<string, IdentityRow>();
  const byStat = new Map<string, IdentityRow>();
  const byFingerprint = new Map<string, IdentityRow[]>();
  for (const row of retained) {
    const key = pathKey(row.library_id, row.rel_path);
    if (byPath.has(key)) throw new Error('duplicate retained identity path');
    byPath.set(key, row);
    const cacheKey = statKey(row);
    if (cacheKey !== null && fingerprintCacheHit(row, row)) {
      byStat.set(cacheKey, row);
    }
    if (row.fingerprint !== null) {
      const group = byFingerprint.get(row.fingerprint) ?? [];
      group.push(row);
      byFingerprint.set(row.fingerprint, group);
    }
  }
  const artists = new Map<string, ArtistIn>(); // name → row
  const creditIds = new Map<string, Promise<string>>();
  function creditId(name: string): Promise<string> {
    const found = creditIds.get(name);
    if (found !== undefined) return found;
    const id = stableId('artist', name);
    creditIds.set(name, id);
    return id;
  }
  const albumInputs = new Map<FileIn, Omit<AlbumInput, 'songId'>>();
  const files: FileIn[] = [];
  const embeddedPictures = new Map<FileIn, Omit<LocalVersion, 'origin'>[]>();
  const coverPictures = new Map<string, LocalVersion>();
  const pictureFiles: PictureFile[] = [];
  const songLyrics = new Map<FileIn, LyricsSource[]>();
  const cleanupPreviews = new Map<string, TextTags>();
  /** Folders whose cover could not be read: their albums keep what is stored. */
  const unreadableCovers = new Set<string>();
  let skipped = 0;

  const unread = new Set<string>();
  /** A cancelled scan ends here instead: its reads fail for that reason only. */
  function skipUnread(path: string, error: unknown) {
    check();
    if (isCancelled(error)) throw error;
    if (unread.has(path)) return;
    unread.add(path);
    log.event('scan_skipped', { path, error });
  }

  /** Runs one album's, song's or artist's step after the catalog is saved. */
  async function skipUnreadable(step: () => Promise<void>) {
    try {
      await step();
    } catch (error) {
      check();
      if (!(error instanceof AcquisitionError)) throw error;
      skipUnread(error.path, error.cause);
    }
  }

  /** Lyrics that could not all be read are no answer: the song keeps its mark
   * and its stored choices. */
  async function observeLyrics(
    file: FileIn,
    old: FileIn | undefined,
    embedded?: LyricsSource[],
  ): Promise<LyricsSource[]> {
    let complete = true;
    const found = await lyrics.sources(
      file.path,
      embedded,
      false,
      lyricsLimit,
      (path, error) => {
        // The song itself: the walk leaves it out and keeps its earlier row.
        if (path === file.path) throw error;
        skipUnread(path, error);
        complete = false;
      },
    );
    file.hasLyrics = found.length > 0 || !complete && !!old?.hasLyrics;
    if (complete) songLyrics.set(file, found);
    return found;
  }

  async function artistPhotos(folder?: ArtistFolder): Promise<LocalVersion[]> {
    if (!folder) return [];
    const { directory, libraryId } = folder;
    const root = sources.find((source) => source.id === libraryId)!.path;
    const versions = new Map<string, LocalVersion>();
    for (
      const path of await acquire(
        directory,
        () => listArtistImages(directory, listFolderNow),
      )
    ) {
      const hash = await acquire(
        path,
        async () => await imageHash(await readLibraryFile(path)),
      );
      versions.set(hash, {
        imageHash: hash,
        imageExt: imageExtension(extOf(path).slice(1)),
        libraryId,
        origin: path.slice(root.length + 1),
      });
    }
    return [...versions.values()];
  }

  async function acquireFingerprint(
    abs: string,
    libraryId: string,
    rel: string,
    stat: FileStat,
    previous: IdentityRow | undefined,
  ): Promise<AudioFingerprint & { fingerprintScanned: boolean }> {
    const key = statKey(stat);
    const cached = fingerprintCacheHit(stat, previous)
      ? previous
      : key === null
      ? undefined
      : byStat.get(key);
    if (cached !== undefined && fingerprintCacheHit(stat, cached)) {
      return {
        fingerprint: cached.fingerprint,
        pcmMd5: cached.pcm_md5,
        fingerprintScanned: true,
      };
    }
    try {
      const audio = await fallbackMedia().fingerprint(abs);
      check();
      return { ...audio, fingerprintScanned: true };
    } catch (error) {
      check();
      log.event('scan_fingerprint_failed', { path: abs, error });
      problem(libraryId, rel, 'fingerprint_failed', error);
      return { fingerprint: null, pcmMd5: null, fingerprintScanned: false };
    }
  }

  const lyricsLimit = await lyrics.maxBytes();
  for (const source of sources) {
    check();
    if (!coverage.libraries.includes(source.id)) continue;
    report('walking');
    const root = source.path.replace(/\/+$/, '') || '/';
    let available = true;
    const unreadable = (path: string, error: unknown) => {
      if (path === '') available = false;
      problem(
        source.id,
        path,
        path === '' ? 'root_unavailable' : 'folder_unreadable',
        error,
      );
      log.event('scan_skipped', { path: join(root, path), error });
    };
    // Even a folder scan reports root availability, independently of its target.
    if (targets.some((t) => t.library === source.id && t.path !== '')) {
      try {
        await listFolderNow(root);
      } catch (error) {
        unreadable('', error);
      }
    }
    for (const target of targets.filter((t) => t.library === source.id)) {
      for await (
        const { abs, rel } of available
          ? walkMedia(root, unreadable, join(root, target.path), options.signal)
          : []
      ) {
        check();
        if (left.has(pathKey(source.id, rel))) continue;
        try {
          const name = rel.slice(rel.lastIndexOf('/') + 1);
          if (isCoverFile(name) || isArtistFile(name)) {
            pictureFiles.push({
              libraryId: source.id,
              rel,
              signature: await pictureSignature(abs),
            });
          }
          if (isArtistFile(name)) continue;
          if (isCoverFile(name)) {
            try {
              coverPictures.set(abs, {
                imageHash: await imageHash(await readLibraryFile(abs)),
                imageExt: imageExtension(extOf(abs).slice(1)),
                libraryId: source.id,
                origin: rel,
              });
            } catch (error) {
              check();
              unreadableCovers.add(dirname(abs));
              if (
                !(error instanceof Deno.errors.NotFound ||
                  error instanceof Deno.errors.PermissionDenied)
              ) throw error;
              skipUnread(abs, error);
            }
            continue;
          }
          const info = await statLibraryFile(abs).catch(() => null);
          progress.filesSeen++;
          report('reading');
          const stat: FileStat = {
            size: info?.size ?? null,
            mtime_ms: info?.mtime?.getTime() ?? null,
            dev: info?.dev ?? null,
            ino: info?.ino ?? null,
          };
          const previous = byPath.get(pathKey(source.id, rel));
          if (!info) {
            problem(
              source.id,
              rel,
              'tags_unreadable',
              'File could not be read',
            );
            skipped++;
            continue;
          }
          const old = oldByPath.get(pathKey(source.id, rel));
          if (scanFileFactsReusable(mode, stat, old)) {
            using _readable = await openLibraryFile(abs);
            const audio = await acquireFingerprint(
              abs,
              source.id,
              rel,
              stat,
              previous,
            );
            const file: FileIn = { ...old!, ...audio, path: abs, stat };
            if (old!.video) {
              file.video = await videoDetails(
                abs,
                old!.video.audio,
                old!.video.subtitles,
              );
            }
            // File tags/probes are cached; sidecars and directory pictures are
            // independent filesystem inputs and must still be observed.
            const embedded = reusableLyrics(old!.scanFacts!, lyricsLimit);
            const localLyrics = await observeLyrics(file, old, embedded);
            if (!embedded) {
              file.scanFacts = {
                ...old!.scanFacts!,
                ...lyricsFacts(localLyrics, lyricsLimit),
              };
            }
            embeddedPictures.set(file, old!.scanFacts!.pictures);
            albumInputs.set(file, file.albumInput!);
            files.push(file);
            continue;
          }
          progress.filesRead++;
          report();
          // A streamless video container has no tags to parse. Classify it before
          // tag parsing so the failure has one useful owner and kind.
          const probe = VIDEO_EXTENSIONS.has(extOf(abs))
            ? await fallbackMedia().probe(abs)
            : undefined;
          if (probe && !probe.hasVideo && !probe.hasAudio) {
            problem(source.id, rel, 'no_streams', 'No audio or video streams');
            skipped++;
            continue;
          }
          const audio = await acquireFingerprint(
            abs,
            source.id,
            rel,
            stat,
            previous,
          );

          let title: string | undefined;
          let trackArtist: string | undefined;
          let albumName: string | undefined;
          let albumArtist: string | undefined;
          let trackNo: number | null = null;
          let discNo: number | null = null;
          let durationMs: number | null = null;
          let genre: string | null = null;
          let year: number | null = null;
          let isVideo = false;
          let video: VideoDetails | undefined;
          let metadata: SongMetadata;
          let pictures: Omit<LocalVersion, 'origin'>[] = [];
          try {
            const meta = await tagReader.read(abs, options.signal);
            metadata = metadataFromTags(meta);
            // Garbage bytes can resolve with an empty format rather than throw.
            if (
              meta.format.container === undefined &&
              meta.format.codec === undefined
            ) {
              throw new Error('unrecognized audio format');
            }
            cleanupPreviews.set(abs, textTagsFromMetadata(meta));
            title = meta.common.title?.trim() || undefined;
            trackArtist = meta.common.artist?.trim() || undefined;
            albumName = meta.common.album?.trim() || undefined;
            // Preserve the tagged fact. Album-level inference owns the fallback.
            albumArtist = meta.common.albumartist?.trim() || undefined;
            const tagged = trackDetailsFromTags(meta);
            metadata.tagDetails = {
              ...tagged,
              credits: await Promise.all(tagged.credits.map(async (credit) => ({
                ...credit,
                artist: {
                  id: await creditId(credit.artist),
                  name: credit.artist,
                },
              }))),
            };
            trackNo = meta.common.track.no;
            discNo = meta.common.disk.no;
            if (meta.format.duration && meta.format.duration > 0) {
              durationMs = Math.round(meta.format.duration * 1000);
            }
            // TCON is multi-valued; keep its first value, as before.
            genre = metadata.genres[0] ?? null;
            year = meta.common.year ?? null;
            pictures = await Promise.all(
              picturesFromMetadata(meta).map(async (picture) => ({
                imageHash: await imageHash(picture.data),
                imageExt: imageExtension(picture.format),
                libraryId: source.id,
              })),
            );
          } catch (error) {
            check();
            log.event('scan_tags_failed', { path: abs, error });
            problem(source.id, rel, 'tags_unreadable', error);
            skipped++;
            continue; // unreadable tags — skip the file, keep scanning
          }
          check();
          if (probe) {
            // Probe decides video-ness and backfills missing duration. An
            // audio-only .mp4 stays a song, and a streamless file is skipped.
            isVideo = probe.hasVideo;
            if (isVideo) {
              metadata.videoWidth = probe.videoWidth ?? null;
              metadata.videoHeight = probe.videoHeight ?? null;
              video = await videoDetails(
                abs,
                probe.audioStreams ?? [],
                probe.subtitleStreams ?? [],
              );
            }
            durationMs ??= probe.durationMs;
          } else if (durationMs === null) {
            durationMs = (await fallbackMedia().probe(abs)).durationMs;
          }
          // Same selected stream as the decoder/transcoder (Demuxer.audio()).
          // Container averages and the tag parser's first stream are not audio facts.
          const details = await fallbackMedia().describeAudio(abs);
          metadata.bitRate = details?.audioBitrate === undefined
            ? null
            : details.audioBitrate / 1000;
          metadata.bitDepth = details?.audioBitdepth ?? null;
          metadata.sampleRate = details?.audioSamplerate ?? null;
          metadata.channels = details?.audioChannels ?? null;

          let artistId: string | null = null;
          if (trackArtist !== undefined) {
            artistId = await creditId(trackArtist);
          }
          const file: FileIn = {
            id: '',
            path: abs,
            rel,
            libraryId: source.id,
            stat,
            ...audio,
            title: title ?? null,
            albumId: null,
            artistId,
            track: trackNo,
            disc: discNo,
            durationMs,
            genre,
            year,
            isVideo,
            video,
            metadata,
            pictureHash: pictures[0]?.imageHash ?? null,
          };
          const localLyrics = await observeLyrics(file, old);
          file.scanFacts = {
            pictures,
            ...lyricsFacts(localLyrics, lyricsLimit),
          };
          embeddedPictures.set(file, pictures);
          albumInputs.set(file, {
            libraryId: source.id,
            rel,
            albumName: albumName ?? null,
            albumArtistTag: albumArtist ?? null,
            trackArtist: trackArtist ?? null,
            disc: discNo,
          });
          file.albumInput = albumInputs.get(file)!;
          rereadFiles.add(file);
          files.push(file);
        } catch (error) {
          check();
          // Permission/mount races can happen after tags, while acquiring audio,
          // captions or lyrics too. Exclude the file at this one I/O boundary;
          // programming/service failures still fail the run atomically.
          if (!isReadFailure(error)) throw error;
          problem(source.id, rel, 'tags_unreadable', error);
          skipped++;
        }
      }
    }
    availability.push({ id: source.id, available });
    progress.librariesDone++;
    report('walking');
  }

  // Resolve the whole walk together: linking during the walk would make an
  // ambiguous group depend on filesystem traversal order.
  const seen = new Set<string>();
  const fresh: FileIn[] = [];
  const newByFingerprint = new Map<string, FileIn[]>();
  const events: EventIn[] = [];
  for (const file of files) {
    const row = byPath.get(pathKey(file.libraryId, file.rel));
    if (row !== undefined) {
      file.id = row.id;
      seen.add(row.id);
      if (
        row.fingerprint !== null && file.fingerprint !== null &&
        row.fingerprint !== file.fingerprint
      ) {
        events.push({ kind: 'audio_changed', file, from: row });
      }
    } else {
      fresh.push(file);
      if (file.fingerprint !== null) {
        const group = newByFingerprint.get(file.fingerprint) ?? [];
        group.push(file);
        newByFingerprint.set(file.fingerprint, group);
      }
    }
  }
  const candidates = new Map<string, IdentityRow[]>();
  for (const [fp, rows] of byFingerprint) {
    candidates.set(
      fp,
      rows.filter((row) =>
        !seen.has(row.id) &&
        (covered(coverage, row.library_id, row.rel_path) ||
          (!scope.libraries && !scope.folder && !scope.scopes &&
            !sources.some((s) => s.id === row.library_id)))
      ),
    );
  }
  // Another program can have taken a song from a place that this scan was not
  // asked to look at. Its sound tells which places are worth a look.
  const isGone = createGoneCheck(sources);
  for (const [fp, group] of newByFingerprint) {
    if (group.length > 1) continue;
    for (const row of byFingerprint.get(fp) ?? []) {
      if (
        !covered(coverage, row.library_id, row.rel_path) &&
        !excluded(coverage, row.library_id, row.rel_path) &&
        await isGone(row.library_id, row.rel_path)
      ) candidates.get(fp)!.push(row);
    }
  }
  const reservedIds = new Set(byId.keys());
  for (const file of fresh) {
    const matches = file.fingerprint === null
      ? []
      : candidates.get(file.fingerprint) ?? [];
    if (
      matches.length === 1 &&
      newByFingerprint.get(file.fingerprint!)?.length === 1
    ) {
      file.id = matches[0].id;
      events.push({ kind: 'linked', file, from: matches[0] });
    } else {
      const key = `${file.libraryId}\n${file.rel}`;
      file.id = await stableId('file', key);
      for (let n = 1; reservedIds.has(file.id); n++) {
        file.id = await stableId('file', `${key}\n${n}`);
      }
      reservedIds.add(file.id);
      if (matches.length > 0) {
        events.push({
          kind: 'ambiguous',
          file,
          candidates: matches.map((row) => row.id),
        });
      }
    }
    seen.add(file.id);
  }

  const preserved = oldFiles.filter((f) =>
    !covered(coverage, f.libraryId, f.rel) && !seen.has(f.id)
  );
  const allFiles = [...files, ...preserved];
  for (const file of allFiles) {
    albumInputs.set(file, file.albumInput!);
    for (const { artist } of file.metadata?.tagDetails?.credits ?? []) {
      artists.set(artist.name, artist);
    }
    const name = file.albumInput!.trackArtist;
    if (name !== null && file.artistId !== null) {
      artists.set(name, { id: file.artistId, name });
    }
  }
  const grouped = await groupAlbums(
    allFiles.map((f) => ({ ...albumInputs.get(f)!, songId: f.id })),
    sources,
    new Map(retained.map((r) => [r.id, r.album_id])),
    retainedAlbums,
  );
  for (const file of allFiles) file.albumId = grouped.fileAlbums.get(file.id)!;
  for (const album of grouped.albums) {
    if (album.artistName !== null) {
      artists.set(album.artistName, {
        id: album.albumArtistId!,
        name: album.artistName,
      });
    }
  }
  const artistMbids = artistMusicBrainzIds(allFiles.map((file) => ({
    ...albumInputs.get(file)!,
    metadata: file.metadata,
  })));
  const sortNames = artistSortNames(allFiles.map((file) => ({
    ...albumInputs.get(file)!,
    metadata: file.metadata,
  })));
  const albumFiles = Map.groupBy(allFiles, (file) => file.albumId);
  report('publishing');
  const { libraries: changedLibraries, changes } = await store.catalog
    .replaceCatalog({
      coverage,
      pictures: pictureFiles,
      preserved,
      scanResult: { runId, startedAt, mode, libraries: availability, problems },
      sources: sources.map(({ id, path }) => ({ id, path })),
      artists: [...artists.values()].map((artist) => ({
        ...artist,
        musicBrainzId: artistMbids.get(artist.name) ?? null,
        sortName: sortNames.get(artist.name) ?? null,
      })),
      albums: grouped.albums.map((album) => ({
        ...album,
        metadata: albumMetadata(albumFiles.get(album.id) ?? []),
      })),
      albumIdentities: grouped.identities,
      albumEvents: grouped.events,
      files,
      events,
      retainedIds: [...byId.keys()],
    }, options.signal);
  await options.published?.({
    complete: completeScanCoverage(coverage, sources),
    mode,
    whole: coversLibraries(coverage, sources),
    coverage: structuredClone(coverage),
    changes,
  });
  // This invalidates only committed catalog facts, even if later candidate
  // acquisition fails or is cancelled. Revocation cannot undo the committed write.
  // Progress and legacy database/update events stay separate.
  options.notify?.emit(['library'], undefined, 'all');
  if (changedLibraries.length) {
    options.notify?.emit(
      ['libraries'],
      { libraries: changedLibraries },
      'admins',
    );
  }
  check();
  // Catalog owns album/root eligibility. Hashes are already prepared outside its
  // exclusive slot; candidates own the separate atomic reconciliation.
  const picturesByAlbum = new Map<string, Map<string, LocalVersion>>();
  // The album's cover is decided, and these files can't take it. Their own
  // picture is no new choice.
  const withoutCover = await store.saves.songsWithoutCover(tagWriterVersion);
  for (const file of files) {
    const versions = picturesByAlbum.get(file.albumId!) ??
      new Map<string, LocalVersion>();
    const own = withoutCover.has(file.id) ? [] : embeddedPictures.get(file);
    for (const picture of own ?? []) {
      if (!versions.has(picture.imageHash)) {
        versions.set(picture.imageHash, { ...picture, origin: file.id });
      }
    }
    picturesByAlbum.set(file.albumId!, versions);
  }
  const coversByFolder = Map.groupBy(
    [...coverPictures].map(([path, picture], order) => ({
      folder: path.slice(0, path.lastIndexOf('/')),
      picture,
      order,
    })),
    ({ folder }) => folder,
  );
  // Local candidates are acquired only for completely observed albums.
  // An excluded track's picture/lyrics facts are not an empty observation.
  const partial = new Set(preserved.map((file) => file.albumId));
  const observed = grouped.albums.filter(({ id }) =>
    picturesByAlbum.has(id) && !partial.has(id)
  );
  const openCovers = await store.candidates.openLocal('cover', 'album');
  const writable = new Map<string, boolean>();
  const albumVersions: LocalVersions[] = [];
  for (let at = 0; at < observed.length; at += OBSERVED_ALBUMS) {
    check();
    const part = observed.slice(at, at + OBSERVED_ALBUMS);
    const { albums: coverSources } = await store.catalog.forWriting
      .coverSources({
        songs: [],
        albums: part.map(({ id }) => id),
      });
    for (const album of part) {
      const versions = picturesByAlbum.get(album.id)!;
      const folders = coverSources.get(album.id)?.directories ?? [];
      // Without all of its covers an album is left out, like a partial one.
      if (folders.some((folder) => unreadableCovers.has(folder))) continue;
      const covers = folders.flatMap((folder) =>
        coversByFolder.get(folder) ?? []
      );
      for (
        const { picture } of covers.sort((a, b) => a.order - b.order)
      ) {
        if (!versions.has(picture.imageHash)) {
          versions.set(picture.imageHash, picture);
        }
      }
      await skipUnreadable(async () => {
        if (versions.size > 1 && !writable.has(album.libraryId)) {
          const library = sources.find((s) => s.id === album.libraryId)!;
          writable.set(
            album.libraryId,
            await acquire(library.path, () => libraryImagesWritable(library)),
          );
        }
        const choices = versions.size > 1 && writable.get(album.libraryId)
          ? [...versions.values()]
          : [];
        if (choices.length || openCovers.has(album.id)) {
          albumVersions.push({ id: album.id, versions: choices });
        }
      });
    }
  }
  check();
  using news = proposalNews(options.notify);
  await store.candidates.reconcileLocal(
    'cover',
    'album',
    albumVersions,
    options.signal,
    news.add,
  );
  // Before suggestions are compared with the files: a fix that failed late may
  // be in its file, and is then not a stale suggestion but one to undo.
  for (const id of await store.candidates.unsettledFieldPublications()) {
    check();
    try {
      const outcome = await settleFieldPublication(store, id);
      if (outcome === 'written' || outcome === 'unwritten') {
        news.add([id]);
      }
    } catch (error) {
      check();
      if (!(error instanceof FieldPublicationUnreadableError)) throw error;
      log.event('scan_cleanup_failed', {
        path: error.path,
        kind: 'read',
        error: error.cause,
      });
    }
  }
  const openFixes = await store.candidates.openFieldSongs();
  // This version may save what an earlier one refused, in unchanged files too.
  const askAgain = await store.saves.songsToAskAgain(tagWriterVersion);
  const firstLook = await store.saves.wavsToLookAt();
  const lookedAt: string[] = [];
  const openLyrics = await store.candidates.openLocal('lyrics', 'song');
  let songVersions: LocalVersions[] = [];
  const reconcileLyrics = async () => {
    const songs = songVersions;
    songVersions = [];
    await store.candidates.reconcileLocal(
      'lyrics',
      'song',
      await lyrics.withoutDecided(songs),
      options.signal,
      news.add,
    );
  };
  const turn = createTurns(CHECKED_SONGS);
  for (const file of files) {
    check();
    // Without all of its lyrics a song is left out, so nothing stored is lost.
    const localLyrics = songLyrics.get(file);
    if (localLyrics) {
      await skipUnreadable(async () => {
        const versions = await lyrics.localVersions(
          file.id,
          sources.find((source) => source.id === file.libraryId)!,
          localLyrics,
        );
        if (versions.length || openLyrics.has(file.id)) {
          songVersions.push({ id: file.id, versions });
        }
      });
    }
    // Quick scans reuse unchanged file facts. Full scans also refresh cleanup
    // after a setting/rule change; incomplete observations never withdraw it.
    const preview = cleanupPreviews.get(file.path);
    const checked = !file.isVideo &&
      (rereadFiles.has(file) || askAgain.has(file.id) ||
        firstLook.has(file.id));
    if (checked) {
      await turn();
      check();
    }
    if (
      checked && cleanup.concerns(file, preview, openFixes.has(file.id))
    ) {
      // Proposals are numbered in the order of the songs.
      await reconcileLyrics();
      let changed: string[];
      try {
        changed = await cleanup.reconcile(
          file,
          preview,
          openFixes.has(file.id),
          options.signal,
        );
      } catch (error) {
        check();
        if (!(error instanceof CleanupAcquisitionError)) throw error;
        log.event('scan_cleanup_failed', {
          path: file.path,
          kind: error.kind,
          error: error.cause,
        });
        continue;
      }
      news.add(changed);
    }
    if (firstLook.has(file.id)) lookedAt.push(file.id);
  }
  check();
  await reconcileLyrics();
  if (lookedAt.length) await store.saves.lookedAt(lookedAt);
  await store.saves.forgetMissing();
  news.add(await store.candidates.withdrawMissingFields());
  const partialArtists = new Set([
    ...preserved.map((file) => file.artistId),
    ...grouped.albums.filter(({ id }) => partial.has(id))
      .map((album) => album.albumArtistId),
  ]);
  const artistFolders = await store.catalog.dedicatedArtistFolders();
  const openPhotos = await store.candidates.openLocal('cover', 'artist');
  const artistVersions: LocalVersions[] = [];
  for (const artist of artists.values()) {
    check();
    if (partialArtists.has(artist.id)) continue;
    await skipUnreadable(async () => {
      const versions = await artistPhotos(artistFolders.get(artist.id));
      if (versions.length > 1 || openPhotos.has(artist.id)) {
        artistVersions.push({
          id: artist.id,
          versions: versions.length > 1 ? versions : [],
        });
      }
    });
  }
  check();
  await store.candidates.reconcileLocal(
    'cover',
    'artist',
    artistVersions,
    options.signal,
    news.add,
  );
  return {
    files: allFiles.length,
    skipped,
    skippedByKind,
    artists: artists.size,
    albums: grouped.albums.length,
  };
}

export interface ScanProgress {
  phase: 'walking' | 'reading' | 'publishing';
  mode: ScanMode;
  scope: ScanSelection;
  librariesDone: number;
  librariesTotal: number;
  filesSeen: number;
  filesRead: number;
  problems: number;
  startedAt: string;
  elapsedMs: number;
}
export interface ScanRequest extends ScanScope {
  mode?: ScanMode;
}
/** Several folders in one run, so that a file which went from one to another is
 * seen in both. */
export interface FoldersScanRequest {
  mode?: ScanMode;
  scopes: ScanScope[];
}
export interface QueuedScan {
  mode: ScanMode;
  scope: ScanSelection;
}
export interface ScanStatus extends Partial<ScanProgress> {
  scanning: boolean;
  /** Files indexed by the last completed scan (0 before the first). */
  count: number;
  /** Configured sources (Navidrome's folderCount extra). */
  folderCount: number;
  /** Completion time of the last scan (Navidrome's lastScan extra). */
  lastScanMs: number | null;
  /** Start time of the latest scan, which can still be running. */
  lastScanStartedMs: number | null;
  /** Start time of the last scan which the catalog holds, for conditional
   * catalog reads: a change that a running scan finds is newer than this. */
  catalogScanStartedMs: number | null;
  lastError: string | null;
  queued: QueuedScan | null;
}
/** What a scan covered, and what it found new, changed or gone there. */
export interface CatalogPublication {
  /** Every configured library was observed without excluded paths. */
  complete: boolean;
  /** A full scan reads every file again. */
  mode: ScanMode;
  /** The scan was meant for every library, whatever it could then read. */
  whole: boolean;
  /** The folders it was meant for, and what it had to leave out of them. */
  coverage: ScanCoverage;
  /** Compared with the catalog before it. Also names what is gone. */
  changes: CatalogChanges;
}
export interface ScanService {
  /** Foreground scan. Concurrent callers await the same result. */
  run(scope?: ScanRequest): Promise<ScanCounts>;
  request(scope?: ScanRequest | FoldersScanRequest): Promise<void>;
  problems(
    libraryId?: LibraryFilter,
  ): Promise<{
    problems: ScanProblem[];
    offset: number;
    limit: number;
    total: number;
    truncated: boolean;
  }>;
  status(): Promise<ScanStatus>;
  /** First successfully finished whole scan, for startup reporting. Finishing
   * does not imply complete coverage of every library. */
  scanned: Promise<ScanCounts>;
  /** Each published whole scan, before post-publication work or the next scan.
   * The subscriber owns the returned release. */
  onCatalogued(
    listener: (publication: CatalogPublication) => void | Promise<void>,
  ): () => void;
  /** Each scan of any kind once it has finished, with everything it changed.
   * The subscriber owns the returned release. */
  onScanned(listener: (publication: CatalogPublication) => void): () => void;
  /** Background entry point, sharing run's single-flight and logging failures. */
  start(
    options?: { afterCurrent?: boolean; ifRunning?: boolean },
  ): Promise<void>;
  /** Stop scanning without waiting. Requests are still accepted, but the next
   * start's full scan serves them. */
  cancel(): void;
  /** Fence intake, cancel the scan and join admitted work and cleanup. */
  close(): Promise<void>;
}

export function createScan(
  store: Store,
  media?: Media,
  opts?: {
    notify?: Notify;
    log?: Log;
    lyrics?: Lyrics;
    state?: State;
    saveCheck?: Pick<SaveCheck, 'ask'>;
    /** Files of the library move only between two scans, never during one. */
    relocations?: { scans: Turn } & Pick<Relocations, 'settle'>;
    tagReader?: () => TagReader;
    /** What the catalog already holds from an earlier process. */
    last?: LastScan | null;
  },
): ScanService {
  const log = opts?.log ?? scopedLog('scan');
  const operations = createOperationScope('Scan');
  const state = opts?.state ?? createState(store);
  declareTagSettings(state);
  createCleanup(store, state);
  state.declare('scan.problemListLimit', {
    type: 'integer',
    default: 1000,
    minimum: 1,
    maximum: 1000,
  });
  state.declare('scan.progressIntervalMs', {
    type: 'integer',
    default: 1000,
    minimum: 1000,
    maximum: 2147483647,
  });
  const scans = opts?.relocations?.scans ?? createTurn();
  let pending: Promise<ScanCounts> | null = null;
  const scanned = Promise.withResolvers<ScanCounts>();
  const catalogListeners = new Set<
    (publication: CatalogPublication) => void | Promise<void>
  >();
  const scanListeners = new Set<(publication: CatalogPublication) => void>();
  let count = opts?.last?.files ?? 0;
  let lastScanMs = opts?.last?.endedMs ?? null;
  let lastScanStartedMs = opts?.last?.startedMs ?? null;
  let catalogScanStartedMs = lastScanStartedMs;
  let lastError: string | null = null;
  let queued: QueuedScan | null = null;
  let progress: ScanProgress | null = null;
  let active = false;
  const stop = new AbortController();
  function cancel() {
    queued = null;
    stop.abort();
  }
  /** A scan which the shutdown ends is no failure: each start scans again. What
   * breaks meanwhile for another reason is one. */
  const logFailure = (error: unknown) => {
    if (isStop(error, stop.signal)) return;
    log.event('scan_failed', { error });
  };
  const enqueue = (request: QueuedScan) => {
    queued = queued
      ? {
        mode: queued.mode === 'full' || request.mode === 'full'
          ? 'full'
          : 'quick',
        scope: mergeScanScopes(queued.scope, request.scope),
      }
      : request;
  };
  const launch = (initial: QueuedScan): Promise<ScanCounts> => {
    if (pending !== null) return pending;
    const launched = operations.run(async (operation) => {
      const signal = AbortSignal.any([operation.signal, stop.signal]);
      try {
        // Preserve scan's deferred launch, not a scheduling policy in the scope.
        // The single-flight receipt is installed before traversal can begin.
        await Promise.resolve();
        let request = initial;
        let counts: ScanCounts | undefined;
        let publication: CatalogPublication | undefined;
        for (;;) {
          signal.throwIfAborted();
          lastScanStartedMs = Date.now();
          lastError = null;
          active = true;
          progress = {
            phase: 'walking',
            ...request,
            librariesDone: 0,
            librariesTotal: 0,
            filesSeen: 0,
            filesRead: 0,
            problems: 0,
            startedAt: new Date(lastScanStartedMs).toISOString(),
            elapsedMs: 0,
          };
          opts?.notify?.emit(['scan'], undefined, 'admins');
          opts?.notify?.emit(['update'], undefined, 'all');
          let timer: ReturnType<typeof setInterval> | undefined;
          let failure: unknown;
          try {
            const interval = await state.getTyped(
              'scan.progressIntervalMs',
            ) as number;
            signal.throwIfAborted();
            timer = setInterval(
              () => opts?.notify?.emit(['scan'], undefined, 'admins'),
              interval,
            );
            const { startedAt } = progress;
            counts = await scans.run(async () => {
              const leave = await opts?.relocations?.settle(signal);
              return await scanLibrary(store, media, log, opts?.lyrics, {
                leave,
                state,
                tagReader: opts?.tagReader?.(),
                selection: request.scope,
                mode: request.mode,
                startedAt,
                progress: (value) => {
                  progress = value;
                },
                published: async function catalogPublished(published) {
                  publication = published;
                  catalogScanStartedMs = lastScanStartedMs;
                  if (Object.keys(request.scope).length) return;
                  for (const listener of [...catalogListeners]) {
                    try {
                      await listener(published);
                    } catch (error) {
                      log.event('notify_listener_failed', { error });
                    }
                  }
                },
                notify: opts?.notify,
                saveCheck: opts?.saveCheck,
                signal,
              });
            }, signal);
            signal.throwIfAborted();
            count = counts.files;
            lastScanMs = Date.now();
            // Core emits after successful completion; hats just consume the event.
            opts?.notify?.emit(['database'], undefined, 'all');
            for (const listener of [...scanListeners]) {
              try {
                listener(publication!);
              } catch (error) {
                log.event('notify_listener_failed', { error });
              }
            }
            if (!Object.keys(request.scope).length) scanned.resolve(counts);
          } catch (error) {
            if (signal.aborted) throw error;
            // A source changed during I/O: the store refused the stale catalog.
            if (error instanceof LibrarySourcesChanged) {
              enqueue({ mode: request.mode, scope: {} });
            } else {
              lastError = error instanceof Error
                ? error.message
                : String(error);
              failure = error;
            }
          } finally {
            clearInterval(timer);
            active = false;
            if (progress) progress.elapsedMs = Date.now() - lastScanStartedMs!;
            opts?.notify?.emit(['scan'], undefined, 'admins');
            opts?.notify?.emit(['update'], undefined, 'all');
          }
          if (queued === null) {
            pending = null;
            if (failure) throw failure;
            return counts!;
          }
          if (failure) log.event('scan_failed', { error: failure });
          request = queued;
          queued = null;
        }
      } finally {
        if (pending === launched) pending = null;
      }
    });
    pending = launched;
    return launched;
  };
  const run = (input: ScanRequest = {}): Promise<ScanCounts> => {
    if (operations.closed || stop.signal.aborted) {
      return Promise.reject(new Error('Scan is closed'));
    }
    if (pending !== null) return pending;
    const { mode = 'full', ...scope } = input;
    // Foreground callers retain their single-flight/full default contract.
    return launch({ scope, mode });
  };
  return {
    run,
    scanned: scanned.promise,
    onCatalogued(listener) {
      catalogListeners.add(listener);
      return () => {
        catalogListeners.delete(listener);
      };
    },
    onScanned(listener) {
      scanListeners.add(listener);
      return () => {
        scanListeners.delete(listener);
      };
    },
    request(input = {}) {
      return operations.run(async ({ signal }) => {
        const { mode = 'quick', ...scope } = input;
        if (mode !== 'quick' && mode !== 'full') {
          throw new LibraryError('invalid_field', 'Invalid scan mode', 'mode');
        }
        const sources = await store.catalog.forWriting.listLibraries();
        const validated = 'scopes' in scope
          ? { scopes: await currentScanScopes(scope.scopes, sources) }
          : await validateScanScope(scope, sources);
        signal.throwIfAborted();
        if ('scopes' in validated && !validated.scopes.length) return;
        if (stop.signal.aborted) return;
        const request = { scope: validated, mode };
        if (pending !== null) enqueue(request);
        else void launch(request).catch(logFailure);
      });
    },
    problems(libraryId) {
      return operations.run(async ({ signal }) => {
        signal.throwIfAborted();
        const limit = await state.getTyped('scan.problemListLimit') as number;
        signal.throwIfAborted();
        return store.scan.problems(
          libraryId,
          limit,
        );
      });
    },
    status() {
      return operations.run(async () => {
        const folderCount = await store.catalog.libraryCount();
        return {
          ...structuredClone(progress ?? {}),
          ...(active && progress
            ? { elapsedMs: Date.now() - Date.parse(progress.startedAt) }
            : {}),
          scanning: active,
          count,
          folderCount,
          lastScanMs,
          lastScanStartedMs,
          catalogScanStartedMs,
          lastError,
          queued: structuredClone(queued),
        };
      });
    },
    start(options = {}) {
      return operations.run(async ({ signal }) => {
        signal.throwIfAborted();
        if (stop.signal.aborted) return;
        if (options.ifRunning && pending === null) return;
        if (options.afterCurrent && pending !== null) {
          enqueue({ mode: 'full', scope: {} });
        }
        try {
          await run();
        } catch (error) {
          logFailure(error);
        }
      });
    },
    cancel,
    close() {
      cancel();
      catalogListeners.clear();
      scanListeners.clear();
      return operations.close();
    },
  };
}
