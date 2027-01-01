import { extname } from 'node:path';
import {
  cleanupRules,
  cleanupRuleVersion,
  type TextTags,
} from './cleanup-rules.ts';
import { eligibleCleanupFields } from './cleanup-eligibility.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  availableBytes,
  collectCleanupRequests,
  createCleanupRequest,
  openCleanupDirectory,
  removeCleanupRequest,
} from './cleanup-staging.ts';
import {
  createBodyIdle,
  type createDeadline,
  type IdleLimit,
} from './body-idle.ts';
import { createFileReceiver, createReceivePart } from './file-receive.ts';
import { type Log, scopedLog } from './logging.ts';
import { type Media, withPrivateDiagnostics } from './media.ts';
import { createOperationScope } from './operations.ts';
import { ownResponseBody } from './response-body.ts';
import { scannerSupportsMedia } from './scan.ts';
import type { State } from './state.ts';
import { tagRefusalText, TagWriteRefusedError } from './tag-refusal.ts';
import { readTextTags, writeTags } from './tags.ts';
import { openLibraryFile } from './library-files.ts';

type CleanupCode =
  | 'invalid_field'
  | 'unknown_field'
  | 'too_large'
  | 'unsupported_media_type'
  | 'upload_incomplete'
  | 'cleanup_refused'
  | 'too_many_cleanup_files'
  | 'storage_full'
  | 'cleanup_unavailable'
  | 'closed';
type RefusalReason =
  | 'before_mismatch'
  | 'no_audio_fingerprint'
  | 'writer_refused';

export class CleanupSessionError extends Error {
  override name = 'CleanupSessionError';
  constructor(
    readonly code: CleanupCode,
    message: string,
    readonly field?: string,
    readonly reason?: RefusalReason,
  ) {
    super(message);
  }
}

const textFields = [
  'title',
  'artists',
  'album',
  'albumArtists',
  'genre',
  'trackNumber',
] as const;

/** Never echo an unknown key: it can itself contain private client text. */
function cleanupObject(
  input: unknown,
  allowed: readonly string[],
  field: string,
): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CleanupSessionError('invalid_field', 'Expected an object', field);
  }
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new CleanupSessionError('unknown_field', 'Unknown field', field);
  }
  return input as Record<string, unknown>;
}

function cleanupText(input: unknown, max: number, field: string): string {
  if (
    typeof input !== 'string' || !input.isWellFormed() ||
    /\p{Cc}/u.test(input)
  ) {
    throw new CleanupSessionError('invalid_field', 'Invalid text', field);
  }
  if (new TextEncoder().encode(input).length > max) {
    throw new CleanupSessionError('too_large', 'Text is too large', field);
  }
  return input;
}

export function validateCleanupTextValue(
  input: unknown,
  field: string,
): string[] | null {
  if (input === null) return null;
  if (!Array.isArray(input) || !input.length) {
    throw new CleanupSessionError('invalid_field', 'Invalid tag value', field);
  }
  return input.map((value) => cleanupText(value, 4096, field));
}

export function validateCleanupName(input: unknown, field = 'name'): string {
  const name = cleanupText(input, 255, field);
  if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) {
    throw new CleanupSessionError('invalid_field', 'Invalid filename', field);
  }
  return name;
}

export function validateCleanupSong(input: unknown, field = 'song') {
  const song = cleanupObject(input, ['ref', 'fileName', 'tags'], field);
  const ref = cleanupText(song.ref, 4096, `${field}.ref`);
  const fileName = validateCleanupName(song.fileName, `${field}.fileName`);
  const raw = cleanupObject(song.tags, textFields, `${field}.tags`);
  const tags = Object.fromEntries(textFields.map((key) => [
    key,
    validateCleanupTextValue(raw[key], `${field}.tags.${key}`),
  ])) as unknown as TextTags;
  return { ref, fileName, tags };
}

export function suggestCleanup(input: unknown) {
  const request = cleanupObject(input, ['songs'], 'body');
  if (!Array.isArray(request.songs) || !request.songs.length) {
    throw new CleanupSessionError('invalid_field', 'Expected songs', 'songs');
  }
  if (request.songs.length > 500) {
    throw new CleanupSessionError('too_large', 'Too many songs', 'songs');
  }
  // Validate the complete batch before invoking any rule.
  const songs = request.songs.map((song, index) =>
    validateCleanupSong(song, `songs[${index}]`)
  );
  return {
    suggestions: songs.map(({ ref, fileName, tags }) => ({
      ref,
      fields: eligibleCleanupFields(
        cleanupRules(tags, fileName),
        extname(fileName).slice(1),
      ),
    })),
    ruleVersion: cleanupRuleVersion,
  };
}

export function validateCleanupMediaName(input: unknown): string {
  const name = validateCleanupName(input);
  if (!scannerSupportsMedia(name)) {
    throw new CleanupSessionError(
      'unsupported_media_type',
      'Unsupported media file',
      'name',
    );
  }
  return name;
}

interface CleanupChanges {
  before: Partial<TextTags>;
  after: Partial<TextTags>;
}

function cleanupValues(input: unknown, field: string): Partial<TextTags> {
  const values = cleanupObject(input, textFields, field);
  return Object.fromEntries(
    Object.keys(values).map((key) => [
      key,
      validateCleanupTextValue(values[key], `${field}.${key}`),
    ]),
  );
}

export function validateCleanupChanges(input: unknown): CleanupChanges {
  const changes = cleanupObject(input, ['before', 'after'], 'Melofon-Cleanup');
  const before = cleanupValues(changes.before, 'before');
  const after = cleanupValues(changes.after, 'after');
  const selected = Object.keys(before);
  if (!selected.length) {
    throw new CleanupSessionError('invalid_field', 'Expected fields', 'before');
  }
  if (
    selected.length !== Object.keys(after).length ||
    selected.some((key) => !Object.hasOwn(after, key)) ||
    isDeepStrictEqual(before, after)
  ) {
    throw new CleanupSessionError(
      'invalid_field',
      'Expected changes to the same fields',
      'after',
    );
  }
  return { before, after };
}

const receiver = createFileReceiver((code, message, field) =>
  new CleanupSessionError(code, message, field)
);

function cleanupUnavailable() {
  return new CleanupSessionError(
    'cleanup_unavailable',
    'File cleanup is unavailable',
  );
}

function cleanupClosed() {
  return new CleanupSessionError('closed', 'File cleanup is closed');
}

function cleanupRefused(
  reason: RefusalReason,
  message = 'The song cannot be cleaned',
) {
  return new CleanupSessionError(
    'cleanup_refused',
    message,
    undefined,
    reason,
  );
}

/** Recognized by code, never by a message, which may name private text. */
export function cleanupStorageError(
  error: unknown,
): CleanupSessionError | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return new CleanupSessionError('storage_full', 'Cleanup storage is full');
  }
  if (
    error instanceof Deno.errors.PermissionDenied ||
    ['EACCES', 'EPERM', 'EROFS', 'EIO', 'ESTALE'].includes(String(code))
  ) return cleanupUnavailable();
}

interface CleanupFileInput {
  name: string;
  changes: unknown;
  body: ReadableStream<Uint8Array> | null;
  contentLength?: string | null;
  contentDigest?: string | null;
  signal?: AbortSignal;
}
interface ReceiveLimits {
  idle: IdleLimit;
  max: number;
  length?: number;
  digest?: string;
}
interface CleanedFile {
  body: ReadableStream<Uint8Array>;
  sizeBytes: number;
  sha256: string;
  audioUnchanged: true;
}

/** Hash and send one open file, so its name can go before it is sent. */
async function openCleanedSong(path: string, signal: AbortSignal) {
  const file = await openLibraryFile(path);
  try {
    const hash = createHash('sha256');
    const buffer = new Uint8Array(256 * 1024);
    let sizeBytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const size = await file.read(buffer);
      if (size === null) break;
      sizeBytes += size;
      hash.update(buffer.subarray(0, size));
    }
    await file.seek(0, Deno.SeekMode.Start);
    return { file, sizeBytes, sha256: hash.digest('hex') };
  } catch (error) {
    file.close();
    throw error;
  }
}

export async function createCleanupFiles(options: {
  dataDir: string;
  state: Pick<State, 'declare' | 'getTyped'>;
  media: {
    probe(path: string): Promise<{ hasAudio: boolean }>;
    fingerprint: Media['fingerprint'];
  };
  writeTags?: typeof writeTags;
  createPart?: typeof createReceivePart;
  availableBytes?: typeof availableBytes;
  deadline?: typeof createDeadline;
  log?: Log;
}) {
  const { dataDir, state, media } = options;
  const log = options.log ?? scopedLog('cleanup-files');
  state.declare('cleanup.maxMegabytes', {
    type: 'integer',
    minimum: 1,
    default: 1024,
  });
  state.declare('cleanup.maxConcurrent', {
    type: 'integer',
    minimum: 1,
    default: 2,
  });
  const bodyIdle = createBodyIdle(state, options.deadline);
  const operations = createOperationScope('File cleanup');
  let active = 0;
  // A private file that could not be removed. Take no more until a restart
  // has removed it.
  let blocked = false;

  function removalFailed(phase: 'startup' | 'request' | 'close') {
    blocked = true;
    const failure = cleanupUnavailable();
    log.event('cleanup_file_storage_failed', { phase, code: failure.code });
    return failure;
  }
  async function collect(phase: 'startup' | 'close') {
    try {
      const count = await collectCleanupRequests(dataDir);
      if (count && phase === 'startup') {
        log.event('cleanup_foreign_objects', { count });
      }
    } catch {
      removalFailed(phase);
    }
  }
  await collect('startup');

  async function receiveSong(
    request: string,
    input: CleanupFileInput,
    limits: ReceiveLimits,
    signal: AbortSignal,
  ) {
    const { path, file } = await (options.createPart ?? createReceivePart)(
      request,
    );
    try {
      await receiver.receive(
        input.body,
        signal,
        limits.idle,
        limits.max,
        limits.length,
        limits.digest,
        file,
      );
      await file.sync();
    } finally {
      await file.close();
    }
    return path;
  }

  async function checkSong(path: string, signal: AbortSignal) {
    if (!(await media.probe(path)).hasAudio) {
      throw new CleanupSessionError(
        'unsupported_media_type',
        'File has no supported audio',
      );
    }
    signal.throwIfAborted();
    let fingerprint: string | null = null;
    try {
      ({ fingerprint } = await media.fingerprint(path));
    } catch { /* Audio that cannot be read has no fingerprint to keep. */ }
    if (!fingerprint) throw cleanupRefused('no_audio_fingerprint');
    signal.throwIfAborted();
  }

  async function changeSong(
    path: string,
    changes: CleanupChanges,
    signal: AbortSignal,
  ) {
    try {
      const tags = await readTextTags(path);
      if (
        (Object.keys(changes.before) as (keyof TextTags)[]).some((field) =>
          !isDeepStrictEqual(tags[field], changes.before[field])
        )
      ) throw cleanupRefused('before_mismatch');
      signal.throwIfAborted();
      await (options.writeTags ?? writeTags)(path, {
        text: changes.after,
        expectedText: changes.before,
      }, signal);
    } catch (error) {
      if (signal.aborted || error instanceof CleanupSessionError) throw error;
      throw cleanupStorageError(error) ?? cleanupRefused(
        'writer_refused',
        error instanceof TagWriteRefusedError
          ? tagRefusalText(error.reason)
          : undefined,
      );
    }
  }

  function fileFailure(
    error: unknown,
    owned: AbortSignal,
    signal: AbortSignal,
  ) {
    if (owned.aborted) return cleanupClosed();
    if (signal.aborted) {
      return new CleanupSessionError('upload_incomplete', 'Request cancelled');
    }
    if (error instanceof CleanupSessionError) return error;
    return cleanupStorageError(error) ?? cleanupUnavailable();
  }

  /** The cleaned song, open and already without a name on disk. */
  async function cleanSong(
    input: CleanupFileInput,
    changes: CleanupChanges,
    limits: ReceiveLimits,
    owned: AbortSignal,
    signal: AbortSignal,
  ) {
    let request: string | undefined;
    let song: Awaited<ReturnType<typeof openCleanedSong>> | undefined;
    let failure: CleanupSessionError | undefined;
    try {
      const directory = await openCleanupDirectory(dataDir);
      // The received file and the writer's copy exist at the same time.
      const needed = 2n * BigInt(limits.length ?? limits.max);
      if (
        await (options.availableBytes ?? availableBytes)(directory) < needed
      ) {
        throw new CleanupSessionError(
          'storage_full',
          'Cleanup storage is full',
        );
      }
      request = await createCleanupRequest(directory);
      const path = await receiveSong(request, input, limits, signal);
      await withPrivateDiagnostics(async () => {
        await checkSong(path, signal);
        await changeSong(path, changes, signal);
      });
      song = await openCleanedSong(path, signal);
    } catch (error) {
      failure = fileFailure(error, owned, signal);
    }
    if (request) {
      try {
        await removeCleanupRequest(request);
      } catch {
        const unavailable = removalFailed('request');
        failure ??= unavailable;
      }
    }
    if (signal.aborted) failure ??= fileFailure(undefined, owned, signal);
    if (!failure) return song!;
    song?.file.close();
    log.event('cleanup_file_failed', {
      code: failure.code,
      reason: failure.reason,
    });
    throw failure;
  }

  async function clean(
    input: CleanupFileInput,
    owned: AbortSignal,
    deliver: (cleaned: CleanedFile) => void,
  ) {
    const signal = input.signal
      ? AbortSignal.any([owned, input.signal])
      : owned;
    validateCleanupMediaName(input.name);
    const changes = validateCleanupChanges(input.changes);
    const length = receiver.length(input.contentLength);
    const digest = receiver.digest(input.contentDigest);
    const [megabytes, concurrent, idle, unread] = await Promise.all([
      state.getTyped('cleanup.maxMegabytes'),
      state.getTyped('cleanup.maxConcurrent'),
      bodyIdle.limit(),
      bodyIdle.answerLimit(),
    ]);
    const max = Number(megabytes) * 1024 * 1024;
    if (length !== undefined && length > max) {
      throw new CleanupSessionError(
        'too_large',
        'Upload is too large',
        'Content-Length',
      );
    }
    if (signal.aborted) throw fileFailure(undefined, owned, signal);
    if (blocked) throw cleanupUnavailable();
    if (active >= Number(concurrent)) {
      throw new CleanupSessionError(
        'too_many_cleanup_files',
        'Too many files are being cleaned',
      );
    }
    active++;
    try {
      const { file, sizeBytes, sha256 } = await cleanSong(
        input,
        changes,
        { idle, max, length, digest },
        owned,
        signal,
      );
      // The open file still uses disk space, so its place is kept until the
      // response has ended, however it ends.
      let silent = false;
      const body = ownResponseBody(
        file.readable,
        undefined,
        signal,
        (expire) =>
          unread(() => {
            silent = true;
            expire();
          }),
      );
      deliver({ body: body.stream, sizeBytes, sha256, audioUnchanged: true });
      await body.settled.catch(() => {});
      // The connection itself ends only when the client reads again or leaves.
      if (silent) {
        log.event('cleanup_file_failed', { code: 'upload_incomplete' });
      }
    } finally {
      active--;
    }
  }

  return {
    suggestions: suggestCleanup,
    validateName: validateCleanupMediaName,
    file(input: CleanupFileInput): Promise<CleanedFile> {
      if (operations.closed) return Promise.reject(cleanupClosed());
      // The file is delivered while its operation lives on until it is sent.
      const result = Promise.withResolvers<CleanedFile>();
      void operations.run(({ signal }) => clean(input, signal, result.resolve))
        .catch(result.reject);
      return result.promise;
    },
    /** End every song in progress. Close still waits for its files to go. */
    cancel() {
      void operations.close();
    },
    async close() {
      await operations.close();
      await collect('close');
    },
  };
}
