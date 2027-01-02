// Core owns receiving and exclusive publication. No catalog identity is assigned here.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { inLibrary } from './libraries.ts';
import type { LibraryRow } from './store/catalog.ts';
import type { State } from './state.ts';
import type { ScanService } from './scan.ts';
import { scannerSupportsMedia } from './scan.ts';
import { createBodyIdle, type createDeadline } from './body-idle.ts';
import { createOperationScope } from './operations.ts';
import { type Log, scopedLog } from './logging.ts';
import { createTurn, type Turn } from './turn.ts';
import {
  cleanReceiveParts,
  createFileReceiver,
  createReceivePart,
  removeReceivePart,
} from './file-receive.ts';
import {
  lstatLibraryFile,
  mayWriteLibrary,
  openLibraryFile,
} from './library-files.ts';

type UploadCode =
  | 'not_found'
  | 'library_unavailable'
  | 'library_read_only'
  | 'invalid_field'
  | 'upload_incomplete'
  | 'unsupported_media_type'
  | 'too_large'
  | 'too_many_uploads'
  | 'storage_full'
  | 'file_exists'
  | 'closed';

export class LibraryUploadError extends Error {
  override name = 'LibraryUploadError';
  constructor(
    readonly code: UploadCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

export interface LibraryUploadInput {
  libraryId: string;
  path: string;
  body: ReadableStream<Uint8Array> | null;
  contentLength?: string | null;
  contentDigest?: string | null;
  signal?: AbortSignal;
}
export interface UploadedFile {
  libraryId: string;
  path: string;
  sizeBytes: number;
  sha256: string;
}
export interface LibraryUpload {
  put(
    input: LibraryUploadInput,
  ): Promise<{ created: boolean; file: UploadedFile }>;
  cancel(): void;
  close(): Promise<void>;
}

export function validateUploadPath(path: string): string {
  if (
    typeof path !== 'string' || !path ||
    /[\\\p{Cc}]/u.test(path) ||
    path.split('/').some((part) =>
      !part || part.startsWith('.') ||
      new TextEncoder().encode(part).length > 255 ||
      !part.isWellFormed()
    )
  ) {
    throw new LibraryUploadError('invalid_field', 'Invalid file path', 'path');
  }
  return path;
}

const receiver = createFileReceiver((code, message, field) =>
  new LibraryUploadError(code, message, field)
);
export const uploadLength = receiver.length;
export const uploadDigest = receiver.digest;

function ioCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

export function uploadFailure(
  error: unknown,
  signal?: AbortSignal,
): LibraryUploadError {
  if (signal?.aborted) {
    return new LibraryUploadError('upload_incomplete', 'Upload cancelled');
  }
  if (error instanceof LibraryUploadError) return error;
  if (
    error instanceof Deno.errors.PermissionDenied ||
    ['EACCES', 'EPERM', 'EROFS'].includes(ioCode(error) ?? '')
  ) {
    return new LibraryUploadError(
      'library_read_only',
      'Library is not writable',
    );
  }
  if (
    ['ENOSPC', 'EDQUOT'].includes(ioCode(error) ?? '')
  ) return new LibraryUploadError('storage_full', 'Library storage is full');
  if (ioCode(error) === 'ENAMETOOLONG') {
    return new LibraryUploadError(
      'invalid_field',
      'File path is too long',
      'path',
    );
  }
  return new LibraryUploadError(
    'library_unavailable',
    'Library cannot receive this file',
  );
}

/** The operating system refused or failed the call; not a defect in this code. */
function storageError(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory ||
    error instanceof Deno.errors.PermissionDenied ||
    error instanceof Deno.errors.NotCapable ||
    /^E[A-Z0-9]+$/.test(ioCode(error) ?? '');
}

async function existing(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await lstatLibraryFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

function alreadyExists(error: unknown): boolean {
  return error instanceof Deno.errors.AlreadyExists ||
    ioCode(error) === 'EEXIST';
}

/** Validate every existing ancestor, including the destination itself. */
async function uploadAncestors(root: string, path: string) {
  await inLibrary(root, root);
  let current = root;
  let parent = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    const info = await existing(current);
    if (!info) break;
    if (info.isSymlink) {
      throw new LibraryUploadError(
        'invalid_field',
        'Symlink in file path',
        'path',
      );
    }
    await inLibrary(current, root);
    if (current !== join(root, path) && !info.isDirectory) {
      throw new LibraryUploadError(
        'invalid_field',
        'Invalid parent folder',
        'path',
      );
    }
    if (current !== join(root, path)) parent = current;
  }
  return parent;
}

/** A root that became a symlink is refused storage, not a programming error. */
async function uploadFolderInside(path: string, root: string) {
  try {
    await inLibrary(path, root);
  } catch (error) {
    if (storageError(error)) throw error;
    throw new LibraryUploadError(
      'library_unavailable',
      'Library folder is a symlink',
    );
  }
}

async function uploadDirectory(root: string, create: boolean) {
  await uploadFolderInside(root, root);
  let path = root;
  for (const name of ['.melofon', 'uploads']) {
    path = join(path, name);
    if (create) {
      try {
        await mkdir(path);
      } catch (error) {
        if (!alreadyExists(error)) throw error;
      }
    }
    const info = await lstatLibraryFile(path);
    if (info.isSymlink || !info.isDirectory) {
      throw new LibraryUploadError(
        'library_unavailable',
        'Unsafe upload folder',
      );
    }
    await uploadFolderInside(path, root);
  }
  return path;
}

async function cleanUploadParts(root: string) {
  let directory: string;
  try {
    directory = await uploadDirectory(root, false);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  await cleanReceiveParts(directory);
}

async function removeUploadPart(root: string, part: string) {
  // Revalidate ownership, not just a persisted string, before removing anything.
  const directory = await uploadDirectory(root, false);
  await removeReceivePart(directory, part);
}

function deferredCleanupError(error: unknown): boolean {
  return error instanceof LibraryUploadError || storageError(error);
}

async function sameUpload(
  root: string,
  path: string,
  received: { sizeBytes: number; sha256: string },
  signal: AbortSignal,
) {
  await uploadAncestors(root, path);
  const absolute = join(root, path);
  const info = await lstatLibraryFile(absolute);
  if (!info.isFile || info.size !== received.sizeBytes) return false;
  using file = await openLibraryFile(absolute);
  const hash = createHash('sha256');
  const buffer = new Uint8Array(64 * 1024);
  let read = 0;
  for (;;) {
    signal.throwIfAborted();
    const size = await file.read(buffer);
    if (size === null) break;
    read += size;
    if (read > received.sizeBytes) return false;
    hash.update(buffer.subarray(0, size));
  }
  return hash.digest('hex') === received.sha256;
}

/** Records each folder it makes in `created`, also when a later one fails. */
async function createUploadParents(
  root: string,
  path: string,
  created: string[],
) {
  const folders: string[] = [];
  let parent = root;
  for (const segment of path.split('/').slice(0, -1)) {
    const folder = join(parent, segment);
    try {
      await mkdir(folder);
      created.push(folder);
    } catch (error) {
      if (!alreadyExists(error)) throw error;
    }
    folders.push(parent);
    await inLibrary(folder, root);
    if (!(await lstatLibraryFile(folder)).isDirectory) {
      throw new LibraryUploadError(
        'invalid_field',
        'Invalid parent folder',
        'path',
      );
    }
    parent = folder;
  }
  // Include existing ancestors: another admitted upload may just have created
  // one of their children, but not yet synced that new name.
  return [...new Set([...folders, parent])].reverse();
}

/** Remove an unpublished upload's own folders. Only empty ones can go, and
 * none reached through a root that became a symlink. */
async function removeUploadParents(root: string, created: string[]) {
  for (const folder of created.toReversed()) {
    try {
      await uploadFolderInside(folder, root);
      await rmdir(folder);
    } catch (error) {
      if (['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(ioCode(error) ?? '')) {
        return;
      }
      throw error;
    }
  }
}

/** Run work for one key at a time, in order, whatever earlier work did. A signal
 * ends only the wait. */
export function createTurns() {
  const turns = new Map<string, Turn>();
  return async function take<T>(
    key: string,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const turn = turns.get(key) ?? createTurn();
    turns.set(key, turn);
    try {
      return await turn.run(work, signal);
    } finally {
      if (!turn.taken) turns.delete(key);
    }
  };
}

async function syncUploadFolders(folders: string[]) {
  for (const folder of folders) {
    try {
      using file = await openLibraryFile(folder);
      await file.sync();
    } catch (error) {
      // Directory fsync is not implemented by every supported mounted filesystem.
      // Refusal cannot turn an already-published song into an apparent failure.
      if (
        error instanceof Deno.errors.NotSupported ||
        error instanceof Deno.errors.InvalidData ||
        error instanceof Deno.errors.BadResource ||
        error instanceof Deno.errors.PermissionDenied ||
        ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EBADF', 'EACCES', 'EPERM', 'EROFS']
          .includes(ioCode(error) ?? '')
      ) continue;
      throw error;
    }
  }
}

async function uploadLinkFailure(
  error: unknown,
  parent: string,
): Promise<never> {
  if (
    error instanceof Deno.errors.PermissionDenied ||
    ['EPERM', 'EACCES'].includes(ioCode(error) ?? '')
  ) {
    // The part was already written. Some filesystems reject all hard links with
    // a permission error even though both folders really are writable.
    await mayWriteLibrary(parent, constants.W_OK | constants.X_OK);
    throw new LibraryUploadError(
      'library_unavailable',
      'Library filesystem does not support exclusive upload publication',
    );
  }
  if (
    error instanceof Deno.errors.NotSupported ||
    ['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK'].includes(ioCode(error) ?? '')
  ) {
    throw new LibraryUploadError(
      'library_unavailable',
      'Library filesystem does not support exclusive upload publication',
    );
  }
  throw error;
}

export async function createLibraryUpload(options: {
  libraries: { listForWriting(): Promise<LibraryRow[]> };
  state: Pick<State, 'declare' | 'getTyped'>;
  media: { probe(path: string): Promise<{ hasAudio: boolean }> };
  scan: Pick<ScanService, 'request'>;
  link?: (source: string, destination: string) => Promise<void>;
  /** By library folder, shared with whoever else makes or removes folders. */
  turns?: ReturnType<typeof createTurns>;
  deadline?: typeof createDeadline;
  log?: Log;
}): Promise<LibraryUpload> {
  const { libraries, state, media, scan } = options;
  const log = options.log ?? scopedLog('library-upload');
  state.declare('uploads.maxMegabytes', {
    type: 'integer',
    minimum: 1,
    default: 4096,
  });
  state.declare('uploads.maxConcurrent', {
    type: 'integer',
    minimum: 1,
    default: 4,
  });
  const bodyIdle = createBodyIdle(state, options.deadline);
  const roots = new Map<string, string>();
  const publication = options.turns ?? createTurns();
  async function uploadLibrary(id: string) {
    const library = (await libraries.listForWriting()).find((row) =>
      row.id === id
    );
    if (!library) {
      throw new LibraryUploadError('not_found', 'Library not found');
    }
    return library;
  }
  /** Folders and link are one turn: a refused upload takes back only folders
   * that no other upload is using. Returns the folders to sync. */
  async function publish(
    root: string,
    input: LibraryUploadInput,
    part: string,
    signal: AbortSignal,
  ) {
    // Receiving can take long: the library may have moved in the meantime.
    if ((await uploadLibrary(input.libraryId)).path !== root) {
      throw new LibraryUploadError(
        'library_unavailable',
        'Library folder changed during the upload',
      );
    }
    const destination = join(root, input.path);
    const created: string[] = [];
    let published = false;
    try {
      await uploadAncestors(root, input.path);
      const folders = await createUploadParents(root, input.path, created);
      await uploadAncestors(root, input.path);
      signal.throwIfAborted();
      try {
        await (options.link ?? link)(part, destination);
      } catch (error) {
        if (alreadyExists(error)) throw error;
        await uploadLinkFailure(error, dirname(destination));
      }
      published = true;
      return folders;
    } finally {
      if (!published) {
        await removeUploadParents(root, created).catch((error) =>
          cleanupFailure(error, input.libraryId, 'upload')
        );
      }
    }
  }
  /** Learn before the body is sent that this storage cannot publish. The
   * second name is an owned part name, so a crash leaves nothing unknown. */
  async function requireHardLinks(root: string, part: string) {
    const directory = dirname(part);
    const second = join(directory, `${crypto.randomUUID()}.part`);
    try {
      await (options.link ?? link)(part, second);
    } catch (error) {
      await uploadLinkFailure(error, directory);
    }
    await removeUploadPart(root, second);
  }
  function cleanupFailure(
    error: unknown,
    library: string,
    phase: 'startup' | 'upload' | 'close',
  ) {
    const failure = uploadFailure(error);
    log.event('library_upload_cleanup_failed', {
      library,
      phase,
      code: failure.code,
      error,
    });
    return failure;
  }
  async function collectParts(
    root: string,
    library: string,
    phase: 'startup' | 'close',
  ) {
    try {
      await cleanUploadParts(root);
    } catch (error) {
      cleanupFailure(error, library, phase);
      // A library's unavailable storage cannot stop unrelated libraries or boot.
      // Owned names remain on disk for the next cleanup after access recovers.
      if (!deferredCleanupError(error)) throw error;
    }
  }
  for (const library of await libraries.listForWriting()) {
    roots.set(library.path, library.id);
    await collectParts(library.path, library.id, 'startup');
  }
  const operations = createOperationScope('Library uploads');
  let active = 0;
  async function put(input: LibraryUploadInput, ownedSignal: AbortSignal) {
    const signal = input.signal
      ? AbortSignal.any([ownedSignal, input.signal])
      : ownedSignal;
    let root: string | undefined;
    let part: string | undefined;
    let admitted = false;
    let published = false;
    let failure: LibraryUploadError | undefined;
    let result: { created: boolean; file: UploadedFile } | undefined;
    // Admission lasts through cleanup and the scan-request receipt.
    try {
      try {
        signal.throwIfAborted();
        const library = await uploadLibrary(input.libraryId);
        root = library.path;
        roots.set(root, library.id);
        if (!library.available || !(await existing(root))?.isDirectory) {
          throw new LibraryUploadError(
            'library_unavailable',
            'Library is unavailable',
          );
        }
        validateUploadPath(input.path);
        const length = uploadLength(input.contentLength);
        const digest = uploadDigest(input.contentDigest);
        const max = Number(await state.getTyped('uploads.maxMegabytes')) *
          1024 *
          1024;
        if (length !== undefined && length > max) {
          throw new LibraryUploadError('too_large', 'Upload is too large');
        }
        const base = root;
        // In turn: a refused upload may be taking back this folder right now.
        await publication(base, async () => {
          const parent = await uploadAncestors(base, input.path);
          if (!scannerSupportsMedia(input.path)) {
            throw new LibraryUploadError(
              'unsupported_media_type',
              'Unsupported media file',
            );
          }
          await mayWriteLibrary(base, constants.W_OK | constants.X_OK);
          await mayWriteLibrary(parent, constants.W_OK | constants.X_OK);
        });
        const idle = await bodyIdle.limit();
        const limit = Number(await state.getTyped('uploads.maxConcurrent'));
        signal.throwIfAborted();
        if (active >= limit) {
          throw new LibraryUploadError('too_many_uploads', 'Too many uploads');
        }
        active++;
        admitted = true;
        const destination = join(root, input.path);
        const previous = await existing(destination);
        let received: { sizeBytes: number; sha256: string };
        if (previous) {
          received = await receiver.receive(
            input.body,
            signal,
            idle,
            max,
            length,
            digest,
          );
          if (!await sameUpload(root, input.path, received, signal)) {
            throw new LibraryUploadError(
              'file_exists',
              'A different file already exists',
            );
          }
          if (!(await media.probe(destination)).hasAudio) {
            throw new LibraryUploadError(
              'unsupported_media_type',
              'File has no supported audio',
            );
          }
        } else {
          const directory = await uploadDirectory(root, true);
          const { path: temporary, file } = await createReceivePart(directory);
          part = temporary;
          try {
            await requireHardLinks(root, part);
            received = await receiver.receive(
              input.body,
              signal,
              idle,
              max,
              length,
              digest,
              file,
            );
            await file.sync();
            signal.throwIfAborted();
            if (!(await media.probe(part)).hasAudio) {
              throw new LibraryUploadError(
                'unsupported_media_type',
                'File has no supported audio',
              );
            }
            await file.chmod(0o666 & ~Deno.umask());
            await file.sync();
            signal.throwIfAborted();
            let folders: string[] = [];
            try {
              folders = await publication(
                base,
                () => publish(base, input, temporary, signal),
              );
              published = true;
            } catch (error) {
              if (!alreadyExists(error)) throw error;
              if (!await sameUpload(root, input.path, received, signal)) {
                throw new LibraryUploadError(
                  'file_exists',
                  'A different file already exists',
                );
              }
            }
            await syncUploadFolders(folders);
          } finally {
            await file.close();
          }
        }
        result = {
          created: published,
          file: { libraryId: input.libraryId, path: input.path, ...received },
        };
      } catch (error) {
        failure = uploadFailure(error, signal);
      } finally {
        try {
          if (root && part) await removeUploadPart(root, part);
        } catch (error) {
          const cleanup = cleanupFailure(error, input.libraryId, 'upload');
          failure ??= cleanup;
        }
      }
      if (!failure || published) {
        try {
          // Publication is never rolled back, so the song is scanned even if a
          // later step failed. An identical retry also requests a scan.
          await scan.request({
            mode: 'quick',
            folder: {
              libraryId: input.libraryId,
              path: dirname(input.path) === '.' ? '' : dirname(input.path),
            },
          });
        } catch (error) {
          failure ??= uploadFailure(error, signal);
        }
      }
      // Cleanup settles before the single public result/error and its diagnostic.
      if (failure) {
        log.event('library_upload_failed', {
          library: input.libraryId,
          code: failure.code,
          published,
        });
        throw failure;
      }
      log.event('library_upload_complete', {
        library: input.libraryId,
        path: result!.file.path,
        sizeBytes: result!.file.sizeBytes,
        sha256: result!.file.sha256,
        created: published,
      });
      return result!;
    } finally {
      if (admitted) active--;
    }
  }
  return {
    put(input) {
      if (operations.closed) {
        return Promise.reject(
          new LibraryUploadError('closed', 'Uploads are closed'),
        );
      }
      return operations.run(({ signal }) => put(input, signal));
    },
    /** Abort receiving. A file that is already linked still finishes. */
    cancel() {
      void operations.close();
    },
    async close() {
      await operations.close();
      for (const library of await libraries.listForWriting()) {
        roots.set(library.path, library.id);
      }
      for (const [root, library] of roots) {
        await collectParts(root, library, 'close');
      }
    },
  };
}
