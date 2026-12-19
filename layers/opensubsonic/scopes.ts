import type { ApiKeyLevel } from '#opensubsonic/types.ts';

const ADMIN_OPERATIONS = [
  'startScan',
  'createPodcastChannel',
  'deletePodcastChannel',
  'refreshPodcasts',
  'downloadPodcastEpisode',
  'deletePodcastEpisode',
  'createInternetRadioStation',
  'updateInternetRadioStation',
  'deleteInternetRadioStation',
  'getUsers',
];

const WRITE_OPERATIONS = [
  'star',
  'unstar',
  'setRating',
  'scrobble',
  'reportPlayback',
  'createBookmark',
  'deleteBookmark',
  'createPlaylist',
  'updatePlaylist',
  'deletePlaylist',
  'savePlayQueue',
  'savePlayQueueByIndex',
  'createShare',
  'updateShare',
  'deleteShare',
];

export const API_KEY_DENIED = 'User is not authorized for the given operation.';
export const INVALID_API_KEY = 'Invalid API key.';

/** Access follows the operation, since Subsonic permits writes over GET. */
export function operationAccess(operation: string): 'read' | 'write' | 'admin' {
  if (ADMIN_OPERATIONS.includes(operation)) return 'admin';
  if (WRITE_OPERATIONS.includes(operation)) return 'write';
  return 'read';
}

export function apiKeyAllowsOperation(
  effectiveLevel: ApiKeyLevel,
  operation: string,
): boolean {
  const access = operationAccess(operation);
  switch (access) {
    case 'admin':
      return effectiveLevel === 'admin';
    case 'write':
      return effectiveLevel !== 'readonly';
    case 'read':
      return true;
  }
}

/** Keep core's account-role check, and let an API key narrow it. */
export function credentialAccess(effectiveLevel?: ApiKeyLevel) {
  return {
    asAdmin: effectiveLevel === undefined || effectiveLevel === 'admin',
  };
}
