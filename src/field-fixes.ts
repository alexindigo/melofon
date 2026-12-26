// Core owns filesystem acquisition and durable, field-local undo payloads.
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Store } from './store/index.ts';
import { type Candidate, ProposalChangedError } from './store/candidates.ts';
import type { FieldFixes, TextField, TextTags } from './cleanup-rules.ts';
import { inLibrary } from './libraries.ts';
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

export async function fieldTarget(store: Store, candidate: Candidate) {
  proposalFieldFixes(candidate);
  const song = await store.catalog.getSong(candidate.entityId);
  // The song's own library, not the one it was in when this was suggested.
  const library = (await store.catalog.listLibraries()).find((row) =>
    row.id === song?.libraryId
  );
  if (!song || !library) throw new ProposalChangedError();
  try {
    await inLibrary(song.path, library.path);
    for (const path of [library.path, dirname(song.path), song.path]) {
      await access(path, constants.W_OK);
    }
  } catch (error) {
    if (['EACCES', 'EROFS'].includes((error as { code?: string }).code ?? '')) {
      throw new TagFixLibraryError();
    }
    throw new ProposalChangedError();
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
      await assertPublicationInput(song.path, previous);
      return previous;
    }
    if (previous.direction !== 'accept' || !previous.completed) {
      throw new ProposalChangedError();
    }
    await assertFieldValues(song.path, previous.after);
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
    await assertPublicationInput(song.path, previous);
    return previous;
  }
  const expected = Object.fromEntries(
    Object.entries(chosen).map(([key, fix]) => [key, fix!.before]),
  );
  const before = tagFileSignature(await Deno.lstat(song.path));
  const original = await snapshotTextTags(
    song.path,
    Object.keys(chosen) as TextField[],
  );
  if (
    !isDeepStrictEqual(original.values, expected) ||
    !isDeepStrictEqual(before, tagFileSignature(await Deno.lstat(song.path)))
  ) {
    throw new ProposalChangedError();
  }
  if (
    !canRestoreEmptyTextTag(await readTextTagFormat(song.path)) &&
    Object.values(original.values).some((values) => values?.includes(''))
  ) {
    throw new ProposalChangedError();
  }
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

/** Recovery recognizes only this job's staged bytes, not an external writer
 * coincidentally making the same chosen values. */
export async function fieldPublicationAlreadyWritten(
  path: string,
  payload: FieldPublication,
) {
  return !!payload.stagedFileHash &&
    await textTagFileHash(path) === payload.stagedFileHash;
}

async function assertPublicationInput(path: string, payload: FieldPublication) {
  if (await fieldPublicationAlreadyWritten(path, payload)) return;
  await assertFieldValues(path, publicationExpected(payload));
}
