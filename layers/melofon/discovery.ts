export const apiIdentity = {
  version: 1,
  features: [
    'podcasts-write',
    'shares',
    'playlists-write',
    'radio-write',
    'radio-stream',
    'personal',
    'bookmarks',
    'downloads',
    'admin-users-delete',
    'proposals',
  ] as readonly string[],
} as const;

export function withApiIdentity<T extends object>(status: T) {
  return { ...status, api: apiIdentity };
}
