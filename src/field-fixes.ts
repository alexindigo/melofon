// Core owns filesystem acquisition and durable, field-local undo payloads.
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Store } from './store/index.ts';
import {
  type Candidate,
  ProposalChangedError,
  SongFileMissingError,
  SongFileRefusedError,
} from './store/candidates.ts';
import type { FieldFixes, TextField, TextTags } from './cleanup-rules.ts';
import { inLibrary, PathOutsideLibraryError } from './libraries.ts';
import {
  canRestoreEmptyTextTag,
  readTextTagFormat,
  readTextTags,
  snapshotTextTags,
  tagFileSignature,
  textTagFileHash,
  textTagProperties,
  type TextTagSnapshot,
} from './tags.ts';
import { lstatLibraryFile, mayWriteLibrary } from './library-files.ts';

export class TagFixSelectionError extends Error {
  override name = 'TagFixSelectionError';
  readonly code = 'invalid_selection';
  constructor() {
    super('Invalid field selection for this proposal');
  }
}
export class TagFixLibraryError extends Error {
  override name = 'TagFixLibraryError';
  readonly code = 'library_read_only';
  constructor() {
    super('The proposal library is read-only');
  }
}
/** The file can't be read now. After a failed save nobody can tell whether it
 * has the fix, so nothing is decided. */
export class FieldPublicationUnreadableError extends Error {
  override name = 'FieldPublicationUnreadableError';
  readonly code = 'library_unavailable';
  constructor(
    readonly path: string,
    cause: unknown,
    message = 'The song cannot be read, and may already have this fix',
  ) {
    super(message, { cause });
  }
}
export interface FieldPublication {
  token: string;
  direction: 'accept' | 'revert';
  original: TextTagSnapshot;
  after: Partial<TextTags>;
  /** Taken from the verified private copy within this job, never at suggestion
   * time. It permits recovery if the process exits after swap but before finish. */
  stagedFileHash?: string;
  completed?: boolean;
}

function textValues(value: unknown): boolean {
  return value === null || Array.isArray(value) && value.length > 0 &&
      value.every((part) => typeof part === 'string' && !part.includes('\0'));
}

export function proposalFieldFixes(candidate: Candidate): FieldFixes {
  const fields = candidate.details.fields;
  if (
    candidate.kind !== 'fields' || candidate.entityType !== 'song' ||
    !fields || typeof fields !== 'object' || Array.isArray(fields) ||
    !Object.keys(fields).length
  ) throw new ProposalChangedError();
  for (const [key, value] of Object.entries(fields)) {
    if (
      !Object.hasOwn(textTagProperties, key) || !value ||
      typeof value !== 'object' || !('before' in value) ||
      !('after' in value) ||
      !textValues(value.before) || !textValues(value.after)
    ) {
      throw new ProposalChangedError();
    }
  }
  return fields as FieldFixes;
}

export function selectFieldFixes(fields: FieldFixes, selection?: TextField[]) {
  const keys = selection ?? Object.keys(fields) as TextField[];
  if (
    !keys.length || new Set(keys).size !== keys.length ||
    keys.some((key) => !Object.hasOwn(fields, key))
  ) throw new TagFixSelectionError();
  // Keep proposal order, not request order.
  return Object.fromEntries(
    Object.entries(fields).filter(([key]) => keys.includes(key as TextField)),
  ) as FieldFixes;
}

export function fieldPublication(
  candidate: Candidate,
): FieldPublication | undefined {
  const payload = candidate.details.fieldPublication as
    | FieldPublication
    | undefined;
  if (!payload) return;
  if (
    typeof payload.token !== 'string' ||
    !['accept', 'revert'].includes(payload.direction) ||
    !payload.original?.values || !payload.after
  ) throw new ProposalChangedError();
  return payload;
}

/** Why a song's path can't be written. Only an absent file is a missing one:
 * a job waits for that, since the song may turn up elsewhere. */
export function fieldTargetError(path: string, error: unknown): Error {
  const code = (error as { code?: string }).code ?? '';
  if (['EACCES', 'EROFS'].includes(code)) return new TagFixLibraryError();
  if (
    error instanceof SongFileRefusedError ||
    error instanceof PathOutsideLibraryError
  ) return new SongFileRefusedError();
  return ['ENOENT', 'ENOTDIR'].includes(code)
    ? new SongFileMissingError()
    : unreadableSong(path, error);
}

/** Nothing has been written at this point. */
function unreadableSong(path: string, error: unknown) {
  return new FieldPublicationUnreadableError(
    path,
    error,
    'The song file cannot be read now. It was left alone.',
  );
}

/** Every look at the song before a job is queued: the file can be damaged or
 * unreadable although its folder and its write permission are fine. */
async function readSong<T>(path: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ProposalChangedError) throw error;
    throw unreadableSong(path, error);
  }
}

export async function fieldTarget(store: Store, candidate: Candidate) {
  proposalFieldFixes(candidate);
  const song = await store.catalog.forWriting.getSong(candidate.entityId);
  // The song's own library, not the one it was in when this was suggested.
  const library = (await store.catalog.forWriting.listLibraries()).find((row) =>
    row.id === song?.libraryId
  );
  if (!song || !library) throw new ProposalChangedError();
  try {
    if (!(await lstatLibraryFile(song.path)).isFile) {
      throw new SongFileRefusedError();
    }
    await inLibrary(song.path, library.path);
    for (const path of [library.path, dirname(song.path), song.path]) {
      await mayWriteLibrary(path);
    }
  } catch (error) {
    throw fieldTargetError(song.path, error);
  }
  return { song, library };
}

export async function assertFieldValues(
  path: string,
  expected: Partial<TextTags>,
) {
  const current = await readTextTags(path);
  if (
    Object.entries(expected).some(([key, value]) =>
      !isDeepStrictEqual(current[key as TextField], value)
    )
  ) throw new ProposalChangedError();
}

/** What Undo needs, taken from a file that still has the expected values. */
async function originalValues(path: string, expected: Partial<TextTags>) {
  const before = tagFileSignature(await lstatLibraryFile(path));
  const original = await snapshotTextTags(
    path,
    Object.keys(expected) as TextField[],
  );
  if (
    !isDeepStrictEqual(original.values, expected) ||
    !isDeepStrictEqual(before, tagFileSignature(await lstatLibraryFile(path)))
  ) {
    throw new ProposalChangedError();
  }
  if (
    !canRestoreEmptyTextTag(await readTextTagFormat(path)) &&
    Object.values(original.values).some((values) => values?.includes(''))
  ) {
    throw new ProposalChangedError();
  }
  return original;
}

export async function prepareFieldPublication(
  store: Store,
  candidate: Candidate,
  direction: 'accept' | 'revert',
  selection?: TextField[],
): Promise<FieldPublication> {
  const { song } = await fieldTarget(store, candidate);
  const fixes = proposalFieldFixes(candidate);
  const previous = fieldPublication(candidate);
  if (direction === 'revert') {
    if (candidate.state !== 'accepted' || !previous) {
      throw new ProposalChangedError();
    }
    if (previous.direction === 'revert' && !previous.completed) {
      await readSong(
        song.path,
        () => assertPublicationInput(song.path, previous),
      );
      return previous;
    }
    if (previous.direction !== 'accept' || !previous.completed) {
      throw new ProposalChangedError();
    }
    await readSong(
      song.path,
      () => assertFieldValues(song.path, previous.after),
    );
    return {
      ...previous,
      token: crypto.randomUUID(),
      direction,
      completed: false,
      stagedFileHash: undefined,
    };
  }
  if (candidate.state === 'accepted') throw new ProposalChangedError();
  const chosen = selectFieldFixes(fixes, selection);
  const after = Object.fromEntries(
    Object.entries(chosen).map(([key, fix]) => [key, fix!.after]),
  );
  // The writer durably records staged bytes before it may swap the live file.
  // Without that receipt no publication took place; a fresh selection is safe.
  if (
    previous?.direction === 'accept' && !previous.completed &&
    previous.stagedFileHash
  ) {
    if (!isDeepStrictEqual(previous.after, after)) {
      throw new TagFixSelectionError();
    }
    await readSong(
      song.path,
      () => assertPublicationInput(song.path, previous),
    );
    return previous;
  }
  const expected = Object.fromEntries(
    Object.entries(chosen).map(([key, fix]) => [key, fix!.before]),
  );
  const original = await readSong(
    song.path,
    () => originalValues(song.path, expected),
  );
  return { token: crypto.randomUUID(), direction, original, after };
}

export function publicationExpected(
  payload: FieldPublication,
): Partial<TextTags> {
  return payload.direction === 'accept'
    ? payload.original.values
    : payload.after;
}
export function publicationValues(
  payload: FieldPublication,
): Partial<TextTags> {
  return payload.direction === 'accept'
    ? payload.after
    : payload.original.values;
}

/** The one decision about an unfinished publication, taken from the file itself:
 * did it get the new values, does it still have the earlier ones, or neither?
 * Without a receipt nothing was put in place, whatever the file says. With one,
 * a later cover or lyrics edit changes the bytes but not this answer. */
export async function fieldPublicationOutcome(
  path: string,
  payload: FieldPublication,
): Promise<'written' | 'unwritten' | 'changed'> {
  if (
    payload.stagedFileHash &&
    await textTagFileHash(path) === payload.stagedFileHash
  ) return 'written';
  const current = await readTextTags(path);
  const has = (values: Partial<TextTags>) =>
    Object.entries(values).every(([key, value]) =>
      isDeepStrictEqual(current[key as TextField], value)
    );
  if (has(publicationExpected(payload))) return 'unwritten';
  return payload.stagedFileHash && has(publicationValues(payload))
    ? 'written'
    : 'changed';
}

/** A late failure leaves a receipt: the file may have been replaced, and the
 * proposal has the only copy of the earlier values. Scans, dismissal and undo
 * settle it here first. Written: finish it, so that Undo is there. Unwritten:
 * drop the receipt, it is an ordinary failure. Otherwise nothing can be undone
 * now and it stays as it is, unless the user puts the proposal away. That works
 * for a dismissed one that was tried again too, but never for an applied one.
 *
 * An answer counts only for the attempt that was looked at. When a retry came
 * in between, the file is looked at again. */
export async function settleFieldPublication(
  store: Store,
  id: string,
  putAway = false,
): Promise<
  'settled' | 'pending' | 'written' | 'unwritten' | 'changed' | 'missing'
> {
  for (;;) {
    const seen = await store.candidates.unsettledFieldPublication(id);
    if (typeof seen === 'string') return seen;
    const payload = fieldPublication(seen.candidate)!;
    const song = await store.catalog.forWriting.getSong(
      seen.candidate.entityId,
    );
    let outcome: 'written' | 'unwritten' | 'changed' | 'missing' = 'missing';
    if (song) {
      try {
        outcome = await fieldPublicationOutcome(song.path, payload);
      } catch (error) {
        throw new FieldPublicationUnreadableError(song.path, error);
      }
    }
    if (outcome === 'written') {
      if (await store.candidates.recoverFieldPublication(seen)) return outcome;
    } else if (
      outcome === 'unwritten' ||
      putAway && seen.candidate.state !== 'accepted'
    ) {
      if (await store.candidates.releaseFieldPublication(seen)) return outcome;
    } else return outcome;
  }
}

async function assertPublicationInput(path: string, payload: FieldPublication) {
  if (await fieldPublicationOutcome(path, payload) === 'changed') {
    throw new ProposalChangedError();
  }
}
