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
    'songs-batch',
    'queue-move-relative',
    'speaker-transfer-precondition',
    'speaker-pair-cancel',
  ] as readonly string[],
} as const;

export function withApiIdentity<T extends object>(status: T) {
  return { ...status, api: apiIdentity };
}
