// Filesystem acquisition belongs to core, reconciliation belongs to the store.
import type { Store } from './store/index.ts';
import { createState, type State } from './state.ts';
import {
  cleanupRules,
  cleanupRuleVersion,
  type FieldFixes,
  type TextTags,
} from './cleanup-rules.ts';
import {
  canRestoreEmptyTextTag,
  readTextTagFormat,
  readTextTags,
  tagFileSignature,
} from './tags.ts';
import { imageHash } from './images.ts';
import type { IAudioMetadata } from 'music-metadata';
import { isDeepStrictEqual } from 'node:util';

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

export function createCleanup(
  store: Store,
  state: Pick<State, 'declare' | 'getTyped'> = createState(store),
  options: { readTextTags?: typeof readTextTags } = {},
) {
  state.declare('cleanup.suggestTagFixes', { type: 'boolean', default: true });
  return {
    async reconcile(
      song: { id: string; path: string; libraryId: string; rel: string },
      observed?: TextTags,
    ) {
      const enabled = await state.getTyped('cleanup.suggestTagFixes');
      const prospective = observed
        ? cleanupRules(observed, song.path)
        : undefined;
      let fields: FieldFixes = {};
      if (
        enabled &&
        (prospective === undefined || Object.keys(prospective).length)
      ) {
        const before = tagFileSignature(await Deno.lstat(song.path));
        const tags = await (options.readTextTags ?? readTextTags)(song.path);
        fields = cleanupRules(tags, song.path);
        if (!canRestoreEmptyTextTag(await readTextTagFormat(song.path))) {
          for (const field of Object.keys(fields) as (keyof TextTags)[]) {
            if (fields[field]!.before?.includes('')) delete fields[field];
          }
        }
        if (
          !isDeepStrictEqual(
            before,
            tagFileSignature(await Deno.lstat(song.path)),
          )
        ) return [];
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
