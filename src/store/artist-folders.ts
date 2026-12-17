import { dirname } from 'node:path';

export interface ArtistFolder {
  directory: string;
  libraryId: string;
}

export interface ArtistPhotoFolder extends ArtistFolder {
  libraryPath: string;
}

export interface ArtistAlbumFolder extends ArtistPhotoFolder {
  albumArtistIds: string[];
  trackArtistIds: string[];
}

/** Write targets stay exclusive; shared album directories are read fallbacks. */
export function rankArtistFolders(albums: readonly ArtistAlbumFolder[]) {
  const candidates = new Map<string, ArtistPhotoFolder | null>();
  const owners = new Map<string, string | null>();
  const shared = new Map<string, Map<string, ArtistPhotoFolder>>();
  for (
    const { directory, libraryId, libraryPath, albumArtistIds, trackArtistIds }
      of albums
  ) {
    const prefix = libraryPath.endsWith('/') ? libraryPath : `${libraryPath}/`;
    const atRoot = directory === libraryPath;
    if (!atRoot && !directory.startsWith(prefix)) continue;
    const albumOwners = albumArtistIds.length ? albumArtistIds : trackArtistIds;
    const owner = albumOwners.length === 1 ? albumOwners[0] : null;
    const participants = new Set([...albumArtistIds, ...trackArtistIds]);
    const folder = { directory, libraryId, libraryPath };
    if (!atRoot && participants.size > 1) {
      for (const id of participants) {
        const folders = shared.get(id) ?? new Map<string, ArtistPhotoFolder>();
        folders.set(directory, folder);
        shared.set(id, folders);
      }
    }
    // Include the album directory itself: an unrelated artist at or below a
    // potential artist folder makes it ineligible.
    for (
      let dir = directory;
      dir !== libraryPath && dir.startsWith(prefix);
      dir = dirname(dir)
    ) {
      if (!owners.has(dir)) owners.set(dir, owner);
      else if (owners.get(dir) !== owner) owners.set(dir, null);
    }
    if (owner === null) continue;
    const current = candidates.get(owner);
    const parent = atRoot ? directory : dirname(directory);
    if (current === undefined) {
      candidates.set(owner, { ...folder, directory: parent });
    } else if (current?.libraryId === libraryId) {
      let dir = current.directory;
      while (dir !== parent && !parent.startsWith(`${dir}/`)) {
        const next = dirname(dir);
        if (next === dir) break;
        dir = next;
      }
      current.directory = dir;
    } else {
      candidates.set(owner, null);
    }
  }

  const dedicated = new Map<string, ArtistPhotoFolder>();
  for (const [id, folder] of candidates) {
    if (folder && owners.get(folder.directory) === id) {
      dedicated.set(id, folder);
    }
  }
  const photoFolders = new Map<string, ArtistPhotoFolder[]>();
  for (const id of new Set([...dedicated.keys(), ...shared.keys()])) {
    const own = dedicated.get(id);
    const ordered = own ? [own] : [];
    const fallbacks = [...shared.get(id)?.entries() ?? []].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    for (const [directory, folder] of fallbacks) {
      if (directory !== own?.directory) ordered.push(folder);
    }
    photoFolders.set(id, ordered);
  }
  return { dedicated, photoFolders };
}
