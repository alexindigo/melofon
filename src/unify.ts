// Core owns picture backups, integrity checks and atomic filesystem publication.
// Store slots never contain filesystem or media work.
import { Buffer } from 'node:buffer';
import { dirname, extname, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Store } from './store/index.ts';
import {
  type Candidate,
  type LocalVersion,
  ProposalChangedError,
  SongFileMissingError,
} from './store/candidates.ts';
import type { LookupJob } from './store/lookups.ts';
import { inLibrary, PathOutsideLibraryError } from './libraries.ts';
import {
  artistImagePaths,
  candidateImagePath,
  embeddedPictures,
  everyEmbeddedPicture,
  imageExtension,
  imageHash,
  isCoverFile,
  libraryImagesWritable,
  readCandidateImage,
  writeCandidateImage,
} from './images.ts';
import { createMedia, type Media } from './media.ts';
import { scopedLog } from './logging.ts';
import { createReleaseSet, releaseOrThrow } from './releases.ts';
import { imageHeader } from './image-header.ts';
import type { CoverResult } from './store/saves.ts';
import {
  fileOf,
  knownAnswer,
  rememberRefusal,
  savedFile,
} from './save-check.ts';
import { readOrRefuse, unchangedFileTags, writeTags } from './tags.ts';
import {
  fieldsChange,
  markTagRefusal,
  type TagRefusal,
  TagWriteRefusedError,
} from './tag-refusal.ts';
import {
  createLyrics,
  embeddedLyrics,
  lyricsHash,
  lyricsSidecarPath,
  lyricsSidecars,
  type LyricsSource,
  lyricsTagValue,
  normalizeLyricsProposal,
  readLyricsSidecar,
  sameLyricsVariants,
  selectLyricsEntries,
  serializedBytes,
  serializeLyrics,
} from './lyrics.ts';
import type { ScanService } from './scan.ts';
import {
  assertFieldValues,
  fieldPublication,
  fieldPublicationOutcome,
  fieldTarget,
  publicationExpected,
  publicationValues,
} from './field-fixes.ts';
import {
  chmodLibraryFile,
  libraryCall,
  listFolderNow,
  lstatLibraryFile,
  mayWriteLibrary,
  openingLibraryCall,
  openLibraryFile,
  openLibraryFileWith,
  readLibraryFile,
  removeLibraryFile,
  renameLibraryFile,
  statLibraryFile,
  throwIfLibraryStopped,
} from './library-files.ts';
import { parseLibraryFile } from './lyrics-metadata.ts';

export type UnifyHandler = (
  job: LookupJob,
  signal: AbortSignal,
) => Promise<void>;

/** Resolve kept identities at execution, never store a stale absolute path in a job. */
export async function unifyTarget(store: Store, candidate: Candidate) {
  if (candidate.entityType !== 'album' || candidate.kind !== 'cover') {
    throw new Error('Not an album cover candidate');
  }
  const album = await store.catalog.forWriting.getAlbum(candidate.entityId);
  if (!album?.songs.length) throw new Error('Candidate album is missing');
  const library = (await store.catalog.forWriting.listLibraries()).find((row) =>
    row.id === album.songs[0].libraryId
  );
  if (
    !library || library.id !== candidate.libraryId ||
    !await libraryImagesWritable(library)
  ) {
    throw new Error('Candidate library is missing or read-only');
  }
  const dirs = await store.catalog.forWriting.albumCoverDirectories(
    candidate.entityId,
  );
  const trackDirs = new Set(album.songs.map((song) => dirname(song.path)));
  const directory = trackDirs.size === 1
    ? dirs[0]
    : dirs.find((dir) => !trackDirs.has(dir));
  if (!directory) {
    throw new Error('Multipart album has no exclusive cover folder');
  }
  return { album, library, dirs, directory };
}

async function covers(dirs: string[]): Promise<string[]> {
  const paths: string[] = [];
  for (const dir of dirs) {
    for (const entry of await listFolderNow(dir)) {
      if (entry.isFile && isCoverFile(entry.name)) {
        paths.push(`${dir}/${entry.name}`);
      }
    }
  }
  return paths.sort();
}

/** Local scan proposals reference live pictures until the first decision saves them. */
export async function materializeCandidate(store: Store, candidate: Candidate) {
  const target = await unifyTarget(store, candidate);
  let bytes = await readCandidateImage(
    target.library,
    candidate.imageHash,
    candidate.imageExt,
  );
  if (bytes === null && candidate.source === 'local') {
    for (const path of await covers(target.dirs)) {
      const image = await readLibraryFile(path);
      if (await imageHash(image) === candidate.imageHash) {
        bytes = image;
        break;
      }
    }
    if (bytes === null) {
      for (const song of target.album.songs) {
        // One unreadable song must not hide the picture of another.
        const pictures = await parseLibraryFile(song.path).then(
          embeddedPictures,
          () => [],
        );
        for (const picture of pictures) {
          if (await imageHash(picture.data) === candidate.imageHash) {
            bytes = picture.data;
            break;
          }
        }
        if (bytes !== null) break;
      }
    }
  }
  if (bytes === null || await imageHash(bytes) !== candidate.imageHash) {
    throw new Error('Candidate image is missing or its hash differs');
  }
  if (!await writeCandidateImage(target.library, bytes, candidate.imageExt)) {
    throw new Error('Candidate library is read-only');
  }
  return {
    ...target,
    bytes,
    imagePath: candidateImagePath(
      target.library,
      candidate.imageHash,
      candidate.imageExt,
    ),
  };
}

/** Artist proposals always have a durable data-dir copy, even when publication
 * can additionally make the choice visible to other library readers. */
export async function materializeArtistPhoto(
  store: Store,
  candidate: Candidate,
  dataDir?: string,
) {
  if (
    candidate.entityType !== 'artist' || candidate.kind !== 'cover' || !dataDir
  ) {
    throw new Error('Not an artist photo candidate or data directory missing');
  }
  if (!await store.catalog.forWriting.artistById(candidate.entityId)) {
    throw new Error('Candidate artist is missing');
  }
  const folder = await store.catalog.artistFolder(candidate.entityId);
  const storage = { path: dataDir };
  let bytes = await readCandidateImage(
    storage,
    candidate.imageHash,
    candidate.imageExt,
  );
  if (!bytes && folder && candidate.source === 'local') {
    for (const path of await artistImagePaths(folder.directory)) {
      const image = await readLibraryFile(path);
      if (await imageHash(image) === candidate.imageHash) {
        bytes = image;
        break;
      }
    }
  }
  if (
    !bytes || !imageHeader(bytes) ||
    await imageHash(bytes) !== candidate.imageHash
  ) {
    throw new Error('Artist photo is missing, invalid or its hash differs');
  }
  if (!await writeCandidateImage(storage, bytes, candidate.imageExt)) {
    throw new Error('Photo data directory is read-only');
  }
  return { bytes, folder, storage };
}

async function unifyArtistPhoto(
  store: Store,
  candidate: Candidate,
  signal: AbortSignal,
  dataDir?: string,
) {
  const { bytes, folder, storage } = await materializeArtistPhoto(
    store,
    candidate,
    dataDir,
  );
  if (!folder) return;
  const library = (await store.catalog.forWriting.listLibraries()).find((row) =>
    row.id === folder.libraryId
  );
  if (!library) return;
  // Read-only artist libraries still accept into server data. No write probes
  // or hidden directories are created in those libraries.
  try {
    await mayWriteLibrary(library.path);
    await mayWriteLibrary(folder.directory);
  } catch (error) {
    if (['EACCES', 'EROFS'].includes((error as { code?: string }).code ?? '')) {
      return;
    }
    throw error;
  }
  await inLibrary(folder.directory, library.path);
  const paths = await artistImagePaths(folder.directory);
  const stats = new Map<string, ReturnType<typeof signature>>();
  const backups: LocalVersion[] = [];
  for (const path of paths) {
    await inLibrary(path, library.path);
    const before = signature(await statLibraryFile(path));
    const image = await readLibraryFile(path);
    const ref = await writeCandidateImage(
      storage,
      image,
      extname(path).slice(1),
    );
    if (!ref) throw new Error('Cannot back up artist photo');
    if (!isDeepStrictEqual(before, signature(await statLibraryFile(path)))) {
      throw new Error('Artist photo changed during backup');
    }
    stats.set(path, before);
    if (ref.hash !== candidate.imageHash) {
      backups.push({
        imageHash: ref.hash,
        imageExt: ref.ext,
        libraryId: null,
        origin: path.slice(library.path.length + 1),
      });
    }
  }
  await store.candidates.preserveLocal(
    candidate.entityId,
    backups,
    'cover',
    'artist',
  );
  const destination = `${folder.directory}/artist.${
    imageExtension(candidate.imageExt)
  }`;
  const prefix = `.unify-${candidate.id}.`;
  await removeInterrupted(new Set([folder.directory]), prefix);
  const temporary = `${folder.directory}/${prefix}${crypto.randomUUID()}`;
  const unchanged = async (path: string) => {
    const current = await lstatLibraryFile(path).then(async (stat) => {
      await inLibrary(path, library.path);
      return signature(stat);
    }, (error) => {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    });
    if (!isDeepStrictEqual(current, stats.get(path))) {
      throw new Error('Artist photo changed before publication');
    }
  };
  try {
    await openingLibraryCall(
      temporary,
      () => Deno.writeFile(temporary, bytes, { createNew: true, mode: 0o644 }),
    );
    await syncFile(temporary);
    signal.throwIfAborted();
    if (
      !isDeepStrictEqual(
        folder,
        await store.catalog.artistFolder(candidate.entityId),
      )
    ) throw new Error('Artist folder changed before publication');
    const current = await store.candidates.byId(candidate.id);
    if (!current || current.state === 'rejected') {
      throw new Error('Photo choice was withdrawn');
    }
    await mayWriteLibrary(library.path);
    if (!isDeepStrictEqual(paths, await artistImagePaths(folder.directory))) {
      throw new Error('Artist photos changed before publication');
    }
    for (const path of new Set([...paths, destination])) await unchanged(path);
    await renameLibraryFile(temporary, destination);
    for (const path of paths) {
      if (path !== destination) {
        await unchanged(path);
        await removeLibraryFile(path);
      }
    }
    await syncFile(folder.directory);
  } finally {
    await removeLibraryFile(temporary).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}

function signature(stat: Deno.FileInfo) {
  return [stat.dev, stat.ino, stat.size, stat.mtime?.getTime(), stat.mode];
}

async function syncFile(path: string) {
  using file = await openLibraryFile(path);
  await file.sync();
}

/** A lyrics choice already contains its bounded text. Resolving it checks
 * current ownership and write permission without changing the filesystem. */
export async function materializeLyrics(
  store: Store,
  candidate: Candidate,
  indexes?: number[],
) {
  if (candidate.entityType !== 'song' || candidate.kind !== 'lyrics') {
    throw new Error('Not a song lyrics candidate');
  }
  const song = await store.catalog.forWriting.getSong(candidate.entityId);
  if (!song) throw new Error('Candidate song is missing');
  const library = (await store.catalog.forWriting.listLibraries()).find((l) =>
    l.id === song.libraryId
  );
  if (!library || library.id !== candidate.libraryId) {
    throw new Error('Candidate library is missing');
  }
  const limit = await createLyrics(store).maxBytes();
  const proposal = await normalizeLyricsProposal(candidate, limit);
  const entries = selectLyricsEntries(proposal, indexes);
  if (serializedBytes(entries) > limit) {
    throw new Error('Chosen lyrics exceed lyrics.maxBytes');
  }
  await inLibrary(song.path, library.path);
  await mayWriteLibrary(library.path);
  await mayWriteLibrary(dirname(song.path));
  await mayWriteLibrary(song.path);
  return {
    song,
    library,
    entries,
    proposal,
    entry: entries.length === 1 ? entries[0] : undefined,
  };
}

async function unifyLyrics(
  store: Store,
  candidate: Candidate,
  signal: AbortSignal,
  write: typeof writeTags,
) {
  const { song, library, entries } = await materializeLyrics(store, candidate);
  const beforeStat = signature(await statLibraryFile(song.path));
  const { beforeMeta, beforeTags } = await readOrRefuse(
    song.path,
    async () => {
      const beforeMeta = await parseLibraryFile(song.path);
      const beforeTags = await unchangedFileTags(
        song.path,
        { lyrics: true },
        beforeMeta,
      );
      return { beforeMeta, beforeTags };
    },
  );
  const lyrics = createLyrics(store);
  const limit = await lyrics.maxBytes();
  const texts = entries.map(serializeLyrics);
  const media = createMedia();
  const before = await media.fingerprint(song.path);
  if (!before.fingerprint) throw new Error('No afp/1 fingerprint');
  const backup = async (source: LyricsSource | Omit<LyricsSource, 'entry'>) => {
    const hash = 'entry' in source
      ? await lyricsHash(source.entry)
      : await imageHash(new TextEncoder().encode(JSON.stringify(source)));
    await store.candidates.preserveLocal(song.id, [{
      libraryId: library.id,
      imageHash: hash,
      imageExt: 'lyrics',
      origin: source.origin === 'embedded'
        ? song.id
        : source.origin.slice(library.path.length + 1),
      details: { lyrics: source },
    }], 'lyrics');
  };
  // Preserve all native entries, even malformed ones that are not displayable.
  for (
    const tag of Object.values(beforeMeta.native).flat().filter((tag) =>
      /^(USLT|ULT|SYLT|LYRICS|©lyr)$/i.test(tag.id)
    )
  ) {
    const source =
      embeddedLyrics({ ...beforeMeta, native: { original: [tag] } })[0] ??
        { origin: 'embedded', native: tag };
    if (new TextEncoder().encode(JSON.stringify(source)).length > limit) {
      throw new Error('Original lyrics exceed lyrics.maxBytes');
    }
    await backup(source);
  }
  const snapshotSidecars = async () => {
    const stats = new Map<string, ReturnType<typeof signature>>();
    for (const path of await lyricsSidecars(song.path)) {
      await inLibrary(path, library.path);
      await mayWriteLibrary(path);
      const { bytes, entry, stat } = await readLyricsSidecar(
        path,
        limit,
        false,
        song.path,
      );
      await backup({
        ...(entry ? { entry } : {}),
        origin: path,
        bytes: Buffer.from(bytes).toString('base64'),
      });
      stats.set(path, signature(stat));
    }
    return stats;
  };
  await snapshotSidecars();
  const directory = dirname(song.path);
  const prefix = `.unify-${candidate.id}.`;
  const backupPrefix = `.unify-backup-${candidate.id}.`;
  await removeInterrupted(new Set([directory]), prefix);
  const temporary = `${directory}/${prefix}${crypto.randomUUID()}`;
  const sides = await Promise.all(entries.map(async (entry, index) => ({
    temporary: `${directory}/${prefix}${crypto.randomUUID()}${
      entry.synced ? '.lrc' : '.txt'
    }`,
    destination: await lyricsSidecarPath(song.path, entry, entries.length > 1),
    text: texts[index],
    entry,
  })));
  async function unchanged(
    path: string,
    expected?: ReturnType<typeof signature>,
  ) {
    const current = await lstatLibraryFile(path).then(async (stat) => {
      await inLibrary(path, library.path);
      return signature(stat);
    }, (error) => {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    });
    if (!isDeepStrictEqual(current, expected)) {
      throw new Error(`File changed before lyrics publication: ${path}`);
    }
  }
  const releases = createReleaseSet();
  async function createTemporary(path: string, mode: number) {
    (await openLibraryFileWith(path, { createNew: true, write: true, mode }))
      .close();
    releases.add(path, async function removeTemporary() {
      try {
        await removeLibraryFile(path);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    });
  }
  const backups = new Map<string, string>();
  async function backUpFile(
    path: string,
    expected: ReturnType<typeof signature>,
  ) {
    const original = await lstatLibraryFile(path);
    await inLibrary(path, library.path);
    if (!original.isFile || !isDeepStrictEqual(signature(original), expected)) {
      throw new Error(`File changed before lyrics backup: ${path}`);
    }
    const copy = `${directory}/${backupPrefix}${crypto.randomUUID()}`;
    await createTemporary(copy, 0o600);
    await openingLibraryCall(path, () => Deno.copyFile(path, copy));
    await chmodLibraryFile(copy, original.mode! & 0o777);
    await libraryCall(
      copy,
      () => Deno.utime(copy, original.atime!, original.mtime!),
    );
    await syncFile(copy);
    backups.set(path, copy);
    return copy;
  }
  const modified = new Map<string, ReturnType<typeof signature> | undefined>();
  const keep = new Set<string>();
  async function restoreFiles() {
    const errors: Error[] = [];
    for (const [path, published] of [...modified].reverse()) {
      const copy = backups.get(path);
      try {
        await inLibrary(directory, library.path);
        // An unrelated edit during publication owns its new bytes.
        await unchanged(path, published);
        if (copy) await renameLibraryFile(copy, path);
        else await removeLibraryFile(path);
      } catch (error) {
        if (copy) keep.add(copy);
        errors.push(
          new Error(
            `Could not restore lyrics file ${path}${
              copy ? ` from ${copy}` : ''
            }`,
            { cause: error },
          ),
        );
      }
    }
    if (modified.size) {
      try {
        await inLibrary(directory, library.path);
        await syncFile(directory);
      } catch (error) {
        errors.push(
          new Error(`Could not sync lyrics rollback in ${directory}`, {
            cause: error,
          }),
        );
      }
    }
    return errors;
  }
  try {
    signal.throwIfAborted();
    const originalMedia = await backUpFile(song.path, beforeStat);
    await createTemporary(temporary, 0o600);
    await openingLibraryCall(
      originalMedia,
      () => Deno.copyFile(originalMedia, temporary),
    );
    await write(temporary, {
      lyrics: entries.map(lyricsTagValue),
    }, signal);
    if (!isDeepStrictEqual(await media.fingerprint(temporary), before)) {
      throw new Error('Tag write changed afp/1 fingerprint');
    }
    const afterMeta = await parseLibraryFile(temporary);
    if (
      !isDeepStrictEqual(
        await unchangedFileTags(temporary, { lyrics: true }, afterMeta),
        beforeTags,
      )
    ) throw new Error('Tag write changed a non-lyrics tag');
    if (
      !sameLyricsVariants(
        embeddedLyrics(afterMeta).map((s) => s.entry),
        entries,
      )
    ) throw new Error('Tag write did not embed the exact chosen lyrics');
    // Edits/additions made during tagging are also archived before replacement.
    const sideStats = await snapshotSidecars();
    const mode = (await statLibraryFile(song.path)).mode! & 0o777;
    await chmodLibraryFile(temporary, mode);
    await syncFile(temporary);
    const publishedStat = signature(await statLibraryFile(temporary));
    const stagedSides = new Map<string, ReturnType<typeof signature>>();
    for (const side of sides) {
      await createTemporary(side.temporary, 0o644);
      await openingLibraryCall(
        side.temporary,
        () => Deno.writeTextFile(side.temporary, side.text, { create: false }),
      );
      await syncFile(side.temporary);
      const readback = await readLyricsSidecar(side.temporary, limit);
      if (!isDeepStrictEqual(readback.entry, side.entry)) {
        throw new Error('Staged sidecar differs from chosen lyrics');
      }
      stagedSides.set(side.destination, signature(readback.stat));
    }
    for (const [path, stat] of sideStats) await backUpFile(path, stat);
    await mayWriteLibrary(library.path);
    await mayWriteLibrary(song.path);
    for (const side of sides) {
      await unchanged(side.destination, sideStats.get(side.destination));
    }
    for (const [path, stat] of sideStats) await unchanged(path, stat);
    // Refuse an unbacked new sidecar instead of racing it out of existence.
    if (
      !isDeepStrictEqual(await lyricsSidecars(song.path), [...sideStats.keys()])
    ) throw new Error('Sidecars changed before lyrics publication');
    await store.candidates.assertLyricsSelectionCurrent(candidate);
    await unchanged(song.path, beforeStat);
    signal.throwIfAborted();
    await renameLibraryFile(temporary, song.path);
    modified.set(song.path, publishedStat);
    for (const side of sides) {
      signal.throwIfAborted();
      await unchanged(side.destination, sideStats.get(side.destination));
      await renameLibraryFile(side.temporary, side.destination);
      modified.set(side.destination, stagedSides.get(side.destination)!);
    }
    for (const [path, stat] of sideStats) {
      if (stagedSides.has(path)) continue;
      signal.throwIfAborted();
      await unchanged(path, stat);
      await removeLibraryFile(path);
      modified.set(path, undefined);
    }
    await syncFile(directory);
    signal.throwIfAborted();
    await unchanged(song.path, publishedStat);
    for (const side of sides) {
      const readback = await readLyricsSidecar(
        side.destination,
        limit,
        false,
        song.path,
      );
      if (!isDeepStrictEqual(readback.entry, side.entry)) {
        throw new Error('Published sidecar differs from chosen lyrics');
      }
    }
    signal.throwIfAborted();
    await store.candidates.finishLyricsSelection(
      candidate,
      await Promise.all(entries.map(async (entry) => ({
        imageHash: await lyricsHash(entry),
        entry,
      }))),
    );
  } catch (error) {
    // Nothing is undone at a stop: the next start does all of it again.
    throwIfLibraryStopped();
    const errors = await restoreFiles();
    if (errors.length) {
      const log = scopedLog('unify');
      for (const error of errors) {
        log.event('lookup_failed', { plugin: 'core.unify', error });
      }
    }
    await releaseOrThrow(
      releases,
      'Lyrics staging cleanup failed',
      {
        error: errors.length
          ? new AggregateError([error, ...errors], 'Lyrics rollback failed')
          : error,
      },
      releases.pending().filter((path) => !keep.has(path)),
    );
    return;
  }
  const { failed } = await releases.release();
  // Originals which an earlier attempt put aside are kept until one succeeds.
  if (!failed.length) {
    await removeInterrupted(new Set([directory]), backupPrefix);
  }
  const log = scopedLog('unify');
  for (const { name: path, error } of failed) {
    log.event('lyrics_cleanup_failed', { path, error });
  }
}

/** The file and the proposal decide this outcome; another attempt cannot. */
export class PublicationRefusedError extends Error {
  override name = 'PublicationRefusedError';
}

function refusedPublication(error: unknown): never {
  if (error instanceof TagWriteRefusedError) {
    throw new PublicationRefusedError(
      markTagRefusal(error.message, error.reason),
      { cause: error },
    );
  }
  if (
    error instanceof ProposalChangedError &&
    !(error instanceof SongFileMissingError)
  ) throw new PublicationRefusedError(error.message, { cause: error });
  throw error;
}

/** Why this file will never take the change, or undefined for anything that
 * another attempt can get past. */
function finalRefusal(error: unknown): TagRefusal | undefined {
  if (error instanceof TagWriteRefusedError) return error.reason;
  if (error instanceof PathOutsideLibraryError) return 'not_a_file';
}

/** What an attempt that was killed left beside the songs. The name holds the
 * proposal's ID, and one proposal is published by one job at a time. */
async function removeInterrupted(directories: Set<string>, prefix: string) {
  for (const directory of directories) {
    try {
      for (const entry of await listFolderNow(directory)) {
        if (entry.isFile && entry.name.startsWith(prefix)) {
          await removeLibraryFile(`${directory}/${entry.name}`);
        }
      }
    } catch { /* The song or folder that needs it reports the problem. */ }
  }
}

/** One accepted cover for a whole album. Every song is copied, saved, compared
 * and put in place on its own: one that can't take the cover, or can't be read
 * now, never stops the others or the folder's picture. */
async function unifyAlbumCover(
  store: Store,
  candidate: Candidate,
  signal: AbortSignal,
  write: typeof writeTags,
  media: Pick<Media, 'fingerprint'>,
) {
  const { album, library, dirs, directory, bytes } = await materializeCandidate(
    store,
    candidate,
  );
  const prefix = `.unify-${candidate.id}.`;
  await removeInterrupted(
    new Set([directory, ...album.songs.map((song) => dirname(song.path))]),
    prefix,
  );
  const versions = new Map<string, LocalVersion>();
  const pending = new Map<string, LocalVersion>();
  async function backup(data: Uint8Array, ext: string, origin: string) {
    const hash = await imageHash(data);
    if (hash === candidate.imageHash || versions.has(hash)) return;
    const reference = await writeCandidateImage(library, data, ext);
    if (!reference) {
      throw new Error('Cannot back up picture in read-only library');
    }
    versions.set(hash, {
      imageHash: hash,
      imageExt: reference.ext,
      libraryId: library.id,
      origin,
    });
    pending.set(hash, versions.get(hash)!);
  }
  async function persistBackups() {
    if (!pending.size) return;
    await store.candidates.preserveLocal(album.album.id, [...pending.values()]);
    pending.clear();
  }
  async function backUpSong(song: { id: string; path: string }) {
    await inLibrary(song.path, library.path);
    const { meta, pictures } = await readOrRefuse(song.path, async () => {
      const meta = await parseLibraryFile(song.path);
      return { meta, pictures: everyEmbeddedPicture(meta) };
    });
    for (const picture of pictures) {
      await backup(picture.data, imageExtension(picture.format), song.id);
    }
    return { meta, pictures };
  }
  async function backUpCover(path: string) {
    await inLibrary(path, library.path);
    await backup(
      await readLibraryFile(path),
      path.slice(path.lastIndexOf('.') + 1),
      path.slice(library.path.length + 1),
    );
  }

  const result: CoverResult = { changed: [], refused: [], waiting: [] };
  const failures: Error[] = [];
  function setAside(songId: string, path: string, error: unknown) {
    signal.throwIfAborted();
    const reason = finalRefusal(error);
    if (reason) result.refused.push({ songId, reason });
    else {
      result.waiting.push(songId);
      failures.push(new Error(`${path}: ${error}`, { cause: error }));
    }
    return reason;
  }

  async function saveSong(song: { id: string; path: string }) {
    // Everything below is about this one file. When another takes its place,
    // nothing of it is written or concluded, and the next attempt starts anew.
    const beforeStat = await statLibraryFile(song.path);
    const before = fileOf(beforeStat);
    const unchanged = async () => {
      if (
        !isDeepStrictEqual(
          signature(await statLibraryFile(song.path)),
          signature(beforeStat),
        )
      ) throw new Error('Track changed during tag write');
    };
    // A long job can encounter a new local picture since its initial
    // snapshot. Save the current version too before replacing this track.
    const { meta: beforeMeta, pictures } = await backUpSong(song);
    if (
      pictures.length === 1 &&
      await imageHash(pictures[0].data) === candidate.imageHash
    ) return;
    const known = await knownAnswer(store, song.id, 'cover', before);
    await unchanged();
    if (known) throw new TagWriteRefusedError('Known refusal', known);
    await persistBackups();
    const temporary = `${dirname(song.path)}/${prefix}${song.id}`;
    try {
      const beforeTags = await readOrRefuse(
        song.path,
        () => unchangedFileTags(song.path, { picture: true }, beforeMeta),
      );
      // Atomic rename is directory-authorized; explicitly honor an unwritable
      // original as well, rather than silently bypassing its permissions.
      await mayWriteLibrary(song.path);
      const fingerprint = await media.fingerprint(song.path);
      if (!fingerprint.fingerprint) throw new Error('No afp/1 fingerprint');
      // Reserve a private same-folder file; no recognized media suffix, so a
      // concurrent scan cannot index an incomplete tag write.
      (await openLibraryFileWith(temporary, {
        createNew: true,
        write: true,
        mode: 0o600,
      })).close();
      await openingLibraryCall(
        song.path,
        () => Deno.copyFile(song.path, temporary),
      );
      const ext = imageExtension(candidate.imageExt);
      await write(temporary, {
        picture: { bytes, mime: `image/${ext === 'jpg' ? 'jpeg' : ext}` },
      }, signal);
      if (
        !isDeepStrictEqual(await media.fingerprint(temporary), fingerprint)
      ) throw new Error('Tag write changed afp/1 fingerprint');
      const afterMeta = await parseLibraryFile(temporary);
      if (
        !isDeepStrictEqual(
          await unchangedFileTags(temporary, { picture: true }, afterMeta),
          beforeTags,
        )
      ) throw new Error('Tag write changed a non-picture tag');
      if (
        afterMeta.common.picture?.length !== 1 ||
        await imageHash(afterMeta.common.picture[0].data) !==
          candidate.imageHash
      ) throw new Error('Tag write did not embed the exact chosen picture');
      signal.throwIfAborted();
      await inLibrary(song.path, library.path);
      await unchanged();
      await chmodLibraryFile(temporary, beforeStat.mode! & 0o777);
      await syncFile(temporary);
      await mayWriteLibrary(library.path);
      await renameLibraryFile(temporary, song.path);
    } catch (error) {
      if (error instanceof TagWriteRefusedError) {
        await rememberRefusal(store, song.id, 'cover', before, error.reason);
      }
      throw error;
    } finally {
      await removeLibraryFile(temporary).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
    }
  }

  async function saveFolderPicture() {
    signal.throwIfAborted();
    await inLibrary(directory, library.path);
    // Refresh at the publication boundary: covers may have been edited or
    // added while the tracks were being written. Nothing current is discarded.
    const current = await covers(dirs);
    const stats = new Map<string, ReturnType<typeof signature>>();
    for (const path of current) {
      const observed = signature(await statLibraryFile(path));
      await backUpCover(path);
      if (
        !isDeepStrictEqual(signature(await statLibraryFile(path)), observed)
      ) {
        throw new Error(`Cover changed during backup: ${path}`);
      }
      stats.set(path, observed);
    }
    await persistBackups();
    const extension = imageExtension(candidate.imageExt);
    const destination = `${directory}/cover.${extension}`;
    const temporary = `${directory}/${prefix}cover`;
    async function unchanged(path: string) {
      const now = await statLibraryFile(path).then(signature, (error) => {
        if (error instanceof Deno.errors.NotFound) return undefined;
        throw error;
      });
      if (!isDeepStrictEqual(now, stats.get(path))) {
        throw new Error(`Cover changed before replacement: ${path}`);
      }
    }
    try {
      await openingLibraryCall(
        temporary,
        () =>
          Deno.writeFile(temporary, bytes, { createNew: true, mode: 0o644 }),
      );
      await syncFile(temporary);
      signal.throwIfAborted();
      await mayWriteLibrary(library.path);
      await unchanged(destination);
      await renameLibraryFile(temporary, destination);
      for (const path of current) {
        if (path !== destination) {
          await unchanged(path);
          await removeLibraryFile(path);
        }
      }
    } finally {
      await removeLibraryFile(temporary).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
    }
  }

  // Complete every backup before replacing the first picture. Retried jobs also
  // keep these archived candidates when scans reconcile the live conflict away.
  const readable: typeof album.songs = [];
  for (const song of album.songs) {
    signal.throwIfAborted();
    try {
      await backUpSong(song);
      readable.push(song);
    } catch (error) {
      setAside(song.id, song.path, error);
    }
  }
  try {
    for (const path of await covers(dirs)) await backUpCover(path);
  } catch {
    // Only the folder's own step replaces them, and it needs its own backup.
    signal.throwIfAborted();
  }
  await persistBackups();
  try {
    for (const song of readable) {
      signal.throwIfAborted();
      try {
        await saveSong(song);
        result.changed.push(song.id);
      } catch (error) {
        setAside(song.id, song.path, error);
      }
    }
  } finally {
    // Also when the server stops here: what is done can always be told. Songs
    // it did not get to are waiting.
    const seen = new Set([
      ...result.changed,
      ...result.waiting,
      ...result.refused.map(({ songId }) => songId),
    ]);
    await store.saves.recordCover(candidate.id, {
      ...result,
      waiting: album.songs.map(({ id }) => id).filter((id) =>
        !seen.has(id) || result.waiting.includes(id)
      ),
    });
  }
  try {
    await saveFolderPicture();
  } catch (error) {
    signal.throwIfAborted();
    failures.push(new Error(`${directory}: ${error}`, { cause: error }));
  }
  if (failures.length) {
    throw new Error(failures.map((error) => error.message).join('; '), {
      cause: failures.length === 1 ? failures[0] : new AggregateError(failures),
    });
  }
}

export function createUnify(
  store: Store,
  options: {
    writeTags?: typeof writeTags;
    dataDir?: string;
    scan?: Pick<ScanService, 'request'>;
  } = {},
): UnifyHandler {
  const media = createMedia();
  const write = options.writeTags ?? writeTags;
  return async (job, signal) => {
    signal.throwIfAborted();
    const candidate = await store.candidates.byId(job.factsHash);
    if (!candidate) return;
    if (candidate.entityId !== job.entityId) {
      throw new Error('Unify job target differs');
    }
    if (candidate.kind === 'fields') {
      const { song, library } = await fieldTarget(store, candidate)
        .catch(refusedPublication);
      await removeInterrupted(
        new Set([dirname(song.path)]),
        `.tags-${candidate.id}.`,
      );
      const payload = fieldPublication(candidate);
      if (!payload) throw new Error('Missing durable field publication');
      let current = candidate;
      if (!payload.completed) {
        const outcome = await fieldPublicationOutcome(song.path, payload);
        if (outcome === 'changed') {
          refusedPublication(new ProposalChangedError());
        }
        if (outcome === 'unwritten') {
          const before = await savedFile(song.path);
          await write(song.path, {
            text: publicationValues(payload),
            expectedText: publicationExpected(payload),
            copiesOf: candidate.id,
            ...(payload.direction === 'revert'
              ? { restoreText: payload.original }
              : {}),
            async beforePublish(stagedFileHash) {
              signal.throwIfAborted();
              await inLibrary(song.path, library.path);
              const live = await store.catalog.forWriting.getSong(song.id);
              if (live?.path !== song.path || live.libraryId !== library.id) {
                throw new Error('Song moved during field publication');
              }
              current = await store.candidates.stageFieldPublication(
                current,
                job.id,
                stagedFileHash,
              );
            },
          }, signal).catch(async (error) => {
            // An ordinary file that is refused after all is not offered again.
            if (
              error instanceof TagWriteRefusedError &&
              payload.direction === 'accept'
            ) {
              await rememberRefusal(
                store,
                song.id,
                fieldsChange(candidate.imageHash),
                before,
                error.reason,
              );
            }
            refusedPublication(error);
          });
        }
        signal.throwIfAborted();
        await assertFieldValues(song.path, publicationValues(payload));
        if (!fieldPublication(current)?.stagedFileHash) {
          throw new Error(
            'Field write returned without a staged publication receipt',
          );
        }
        await store.candidates.finishFieldPublication(current, job.id);
      }
      // Publication is durable first. A failed request is retried without
      // rewriting tags; startup scans also see already-published bytes.
      await options.scan?.request({
        mode: 'quick',
        folder: {
          libraryId: library.id,
          path: relative(library.path, dirname(song.path)),
        },
      });
      return;
    }
    if (candidate.state === 'rejected') return;
    if (candidate.kind === 'lyrics') {
      const song = await store.catalog.forWriting.getSong(candidate.entityId);
      const before = song && await savedFile(song.path).catch(() => null);
      await unifyLyrics(
        store,
        candidate,
        signal,
        write,
      ).catch(async (error) => {
        if (error instanceof TagWriteRefusedError && song && before) {
          await rememberRefusal(
            store,
            song.id,
            'lyrics',
            before,
            error.reason,
          );
        }
        refusedPublication(error);
      });
      return;
    }
    if (candidate.state !== 'accepted') return;
    const { entityType, entityId } = candidate;
    try {
      if (entityType === 'artist') {
        await unifyArtistPhoto(store, candidate, signal, options.dataDir);
      } else await unifyAlbumCover(store, candidate, signal, write, media);
    } finally {
      // Also what was saved before it failed. After a kill the job runs again.
      await store.artworkLooks.lookAtSaved(
        entityType === 'artist' ? 'artist' : 'album',
        entityId,
      );
    }
  };
}
