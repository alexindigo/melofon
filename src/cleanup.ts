// Filesystem acquisition belongs to core, reconciliation belongs to the store.
import type { Store } from './store/index.ts';
import { createState, type State } from './state.ts';
import {
  cleanupRules,
  cleanupRuleVersion,
  type FieldFixes,
  type TextTags,
} from './cleanup-rules.ts';
import { readTextTagFormat, readTextTags, tagFileSignature } from './tags.ts';
import { imageHash } from './images.ts';
import type { Candidate } from './store/candidates.ts';
import type { IAudioMetadata } from 'music-metadata';
import { isDeepStrictEqual } from 'node:util';
import { eligibleCleanupFields } from './cleanup-eligibility.ts';

/** Only filesystem/parser acquisition is optional. State and store failures must
 * remain fatal, and an incomplete observation must never withdraw a proposal. */
export class CleanupAcquisitionError extends Error {
  override name = 'CleanupAcquisitionError';
  readonly kind: 'read' | 'parse';
  constructor(cause: unknown) {
    super('Could not acquire cleanup tags', { cause });
    this.kind = cause instanceof Deno.errors.NotFound ||
        cause instanceof Deno.errors.PermissionDenied ||
        cause instanceof Deno.errors.NotADirectory ||
        ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EIO', 'ESTALE'].includes(
          (cause as { code?: string })?.code ?? '',
        )
      ? 'read'
      : 'parse';
  }
}

export async function acquireCleanupTags(
  path: string,
  read: typeof readTextTags = readTextTags,
) {
  try {
    const before = tagFileSignature(await Deno.lstat(path));
    // TagLib's path adapter can erase the OS error kind. Acquire readability
    // here so permission/mount failures remain distinguishable from parsing.
    using _readable = await Deno.open(path, { read: true });
    const tags = await read(path);
    const format = await readTextTagFormat(path);
    const after = tagFileSignature(await Deno.lstat(path));
    return { tags, format, stable: isDeepStrictEqual(before, after) };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    throw new CleanupAcquisitionError(error);
  }
}

/** Scan observations are a cheap eligibility preview, never the exact payload.
 * In particular a reader can omit empty tags or project joined artist credits.
 * Any prospective edit is re-acquired through the writer's property reader. */
export function textTagsFromMetadata(meta: IAudioMetadata): TextTags {
  const common = meta.common;
  const rawTrack = Object.values(meta.native).flat().find((tag) =>
    /^(TRCK|TRK|TRACKNUMBER)$/i.test(tag.id) && typeof tag.value === 'string'
  )?.value as string | undefined;
  return {
    title: common.title === undefined ? null : [common.title],
    artists: common.artists ??
      (common.artist === undefined ? null : [common.artist]),
    album: common.album === undefined ? null : [common.album],
    albumArtists: common.albumartist === undefined
      ? null
      : [common.albumartist],
    genre: common.genre ?? null,
    trackNumber: rawTrack !== undefined
      ? [rawTrack]
      : common.track.no === null
      ? null
      : [
        `${common.track.no}${
          common.track.of === null ? '' : `/${common.track.of}`
        }`,
      ],
  };
}

/** A decision's identity excludes the implementation version and reason prose:
 * the exact same field/before/after edit stays rejected after a rule upgrade. */
export async function fieldFixHash(fields: FieldFixes): Promise<string> {
  return await imageHash(new TextEncoder().encode(JSON.stringify(
    Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
      .map(([field, fix]) => [field, fix!.before, fix!.after]),
  )));
}

const fieldEdit = (field: string, fix: { before: unknown; after: unknown }) =>
  JSON.stringify([field, fix.before, fix.after]);

/** Every single edit the user already turned down: dismissed or undone, or left
 * unchecked while the rest was applied. It stays turned down when the other
 * fields of its proposal change, although that makes it another proposal. */
export function declinedFieldEdits(
  proposals: Pick<Candidate, 'kind' | 'source' | 'state' | 'details'>[],
): Set<string> {
  const declined = new Set<string>();
  for (const { kind, source, state, details } of proposals) {
    if (kind !== 'fields' || source !== 'cleanup') continue;
    const chosen = details.selectedFields as string[] | undefined;
    for (
      const [field, fix] of Object.entries(details.fields as FieldFixes ?? {})
    ) {
      if (
        state === 'rejected' ||
        state === 'accepted' && chosen && !chosen.includes(field)
      ) declined.add(fieldEdit(field, fix));
    }
  }
  return declined;
}

export function createCleanup(
  store: Store,
  state: Pick<State, 'declare' | 'getTyped'> = createState(store),
  options: { readTextTags?: typeof readTextTags } = {},
) {
  state.declare('cleanup.suggestTagFixes', { type: 'boolean', default: true });
  /** Most songs: nothing to suggest and nothing to withdraw. */
  const concerns = (
    song: { path: string },
    observed: TextTags | undefined,
    mayHaveOpen: boolean,
  ) =>
    mayHaveOpen || !observed ||
    Object.keys(cleanupRules(observed, song.path)).length > 0;
  return {
    concerns,
    async reconcile(
      song: { id: string; path: string; libraryId: string; rel: string },
      observed?: TextTags,
      mayHaveOpen = true,
    ) {
      if (!concerns(song, observed, mayHaveOpen)) return [];
      const prospective = observed
        ? cleanupRules(observed, song.path)
        : undefined;
      const enabled = await state.getTyped('cleanup.suggestTagFixes');
      let fields: FieldFixes = {};
      if (
        enabled &&
        (prospective === undefined || Object.keys(prospective).length)
      ) {
        const source = await acquireCleanupTags(
          song.path,
          options.readTextTags,
        );
        if (!source.stable) return [];
        fields = eligibleCleanupFields(
          cleanupRules(source.tags, song.path),
          source.format,
        );
        if (Object.keys(fields).length) {
          const declined = declinedFieldEdits(
            await store.candidates.candidatesFor('song', song.id),
          );
          for (const field of Object.keys(fields) as (keyof TextTags)[]) {
            if (declined.has(fieldEdit(field, fields[field]!))) {
              delete fields[field];
            }
          }
        }
      }
      return await store.candidates.reconcileFields(
        song.id,
        Object.keys(fields).length
          ? {
            entityType: 'song',
            entityId: song.id,
            kind: 'fields',
            source: 'cleanup',
            confidence: 'medium',
            imageHash: await fieldFixHash(fields),
            imageExt: 'fields',
            libraryId: song.libraryId,
            origin: song.id,
            details: { ruleVersion: cleanupRuleVersion, fields },
          }
          : undefined,
      );
    },
  };
}
