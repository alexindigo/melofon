export const apiIdentity = {
  version: 1,
  features: [
    'podcasts-write',
    'shares',
    'playlists-write',
    'radio-write',
    'personal',
    'bookmarks',
    'downloads',
    'admin-users-delete',
    'proposals',
    'api-keys',
  ] as readonly string[],
} as const;

export function withApiIdentity<T extends object>(status: T) {
  return { ...status, api: apiIdentity };
}
