import type { NoneMissing } from '#protocol/compatibility.ts';
import type { ApiFeature } from '#protocol/types.ts';

export const apiIdentity = {
  version: 1,
  features: [
    'podcasts-write',
    'shares',
    'playlists-write',
    'playlists-versioned',
    'radio-write',
    'radio-stream',
    'personal',
    'bookmarks',
    'downloads',
    'admin-users-delete',
    'proposals',
    'proposal-publication-status',
    'tag-fixes',
    'proposal-refusals',
    'songs-batch',
    'queue-move-relative',
    'speaker-transfer-precondition',
    'speaker-pair-cancel',
    'library-upload',
    'podcast-episode-stream',
    'cleanup-files',
    'queue-play-entry',
    'podcast-progress',
    'queue-episodes',
    'file-names',
    'queue-remove-guarded',
  ],
} satisfies { version: 1; features: ApiFeature[] };

export type UnadvertisedFeatures = NoneMissing<
  Exclude<ApiFeature, typeof apiIdentity.features[number]>
>;

export function withApiIdentity<T extends object>(status: T) {
  return { ...status, api: apiIdentity };
}
