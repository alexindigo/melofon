// src/playlists.ts — app.playlists owns visibility and edit/delete policy.
// The store keeps occurrences and resolves visible indices atomically.
import type { Store } from './store/index.ts';
import type { Notify } from './notify.ts';
import type { PageWindow } from './store/paging.ts';
import type {
  PlaylistPage,
  PlaylistPageOptions,
  PlaylistPublication,
  PlaylistRow,
  PlaylistUpdate,
  PlaylistWithTracks,
} from './store/playlists.ts';
export type { PlaylistRow, PlaylistWithTracks } from './store/playlists.ts';

export interface PlaylistAccess {
  /** A credential can narrow privileges, never grant admin access. */
  asAdmin?: boolean;
}

export interface Playlists {
  /** Current own/public visibility (admins see all), paged before returning. */
  containingSong(
    username: string,
    songId: string,
    opts: PlaylistPageOptions,
    access?: PlaylistAccess,
  ): Promise<PlaylistPage | null>;
  /** Own-only view for username-based callers. */
  list(username: string): Promise<PlaylistRow[]>;
  /** Stable-account own-only access, including for admins and missing users. */
  listOwnedBy(userId: string): Promise<PlaylistRow[]>;
  getOwnedBy(userId: string, id: string): Promise<PlaylistWithTracks | null>;
  visible(
    username: string,
    forUsername?: string,
    access?: PlaylistAccess,
  ): Promise<PlaylistRow[] | null | 'forbidden'>;
  get(
    username: string,
    id: string,
    access?: PlaylistAccess,
  ): Promise<PlaylistWithTracks | null>;
  summary(
    username: string,
    id: string,
    access?: PlaylistAccess,
  ): Promise<PlaylistRow | null>;
  page(
    username: string,
    pageWindow: PageWindow,
    access?: PlaylistAccess,
  ): Promise<PlaylistPage | null>;
  songPage(
    username: string,
    id: string,
    pageWindow: PageWindow,
    access?: PlaylistAccess,
  ): ReturnType<
    Store['playlists']['songPage']
  >;
  create(
    username: string,
    name: string,
    trackIds: string[],
    public_?: boolean,
    comment?: string | null,
  ): Promise<PlaylistWithTracks>;
  /** Replace the whole track list (Subsonic createPlaylist-by-playlistId). */
  setTracks(
    username: string,
    id: string,
    trackIds: string[],
    public_?: boolean,
    access?: 'ownerOrAdmin',
    policy?: PlaylistAccess,
  ): Promise<PlaylistWithTracks | null | 'forbidden'>;
  /** Metadata edits + incremental adds/removes (Subsonic updatePlaylist). */
  update(
    username: string,
    id: string,
    opts: PlaylistUpdate,
    access?: 'ownerOrAdmin',
    policy?: PlaylistAccess,
  ): Promise<PlaylistWithTracks | null | 'forbidden'>;
  delete(
    username: string,
    id: string,
    policy?: PlaylistAccess,
  ): Promise<boolean | 'forbidden'>;
}

function canSeePrivate(role: 'admin' | 'user', access?: PlaylistAccess) {
  return role === 'admin' && access?.asAdmin !== false;
}

export function createPlaylists(store: Store, notify?: Notify): Playlists {
  function changed({ before, after }: PlaylistPublication) {
    if (!notify) return;
    const row = after ?? before;
    if (!row) return;
    const keys = { playlists: [row.id] };
    if (before?.public || after?.public) {
      notify.emit(['library'], keys, 'all');
      return;
    }
    notify.emit(['library'], keys, { userId: row.ownerId });
    notify.emit(['library'], keys, 'admins');
  }
  async function visibleRow<T extends PlaylistRow>(
    username: string,
    id: string,
    find: (id: string) => Promise<T | null>,
    access?: PlaylistAccess,
  ): Promise<T | null> {
    const user = await store.users.profile(username);
    if (user === null) return null;
    const row = await find(id);
    return row &&
        (row.owner === username || row.public ||
          canSeePrivate(user.role, access))
      ? row
      : null;
  }
  function get(username: string, id: string, access?: PlaylistAccess) {
    return visibleRow(username, id, store.playlists.find, access);
  }
  async function writable(
    username: string,
    id: string,
    access?: 'ownerOrAdmin',
    policy?: PlaylistAccess,
  ) {
    const row = await get(username, id, policy);
    if (row === null || row.owner === username) return row;
    if (
      access === 'ownerOrAdmin' &&
      policy?.asAdmin !== false &&
      (await store.users.profile(username))?.role === 'admin'
    ) return row;
    return 'forbidden' as const;
  }
  return {
    async containingSong(username, songId, opts, access) {
      const user = await store.users.profile(username);
      if (user === null) return null;
      return await store.playlists.containingSong(
        songId,
        opts,
        canSeePrivate(user.role, access) ? undefined : username,
        true,
      );
    },
    list: (username) => store.playlists.list(username),
    listOwnedBy: (userId) => store.playlists.listOwnedBy(userId),
    getOwnedBy: (userId, id) => store.playlists.getOwnedBy(userId, id),
    async visible(username, forUsername, access) {
      const user = await store.users.profile(username);
      if (user === null) return null;
      if (forUsername !== undefined) {
        if (!canSeePrivate(user.role, access)) return 'forbidden';
        if (await store.users.profile(forUsername) === null) return null;
        return await store.playlists.list(forUsername, true);
      }
      return await store.playlists.list(
        canSeePrivate(user.role, access) ? undefined : username,
        true,
      );
    },
    get,
    summary: (username, id, access) =>
      visibleRow(username, id, store.playlists.summary, access),
    async page(username, pageWindow, access) {
      const user = await store.users.profile(username);
      return user && store.playlists.page(
        pageWindow,
        canSeePrivate(user.role, access) ? undefined : username,
      );
    },
    async songPage(username, id, pageWindow, access) {
      const user = await store.users.profile(username);
      return user && store.playlists.songPage(
        id,
        pageWindow,
        canSeePrivate(user.role, access) ? undefined : username,
      );
    },
    async create(username, name, trackIds, public_, comment) {
      const result = await store.playlists.create(
        username,
        name,
        trackIds,
        public_,
        comment,
      );
      changed(result);
      return result.after;
    },
    async setTracks(username, id, trackIds, public_, access, policy) {
      const row = await writable(username, id, access, policy);
      if (row === null || row === 'forbidden') return row;
      const result = await store.playlists.setTracks(
        row.owner,
        id,
        trackIds,
        public_,
      );
      if (result) changed(result);
      return result?.after ?? null;
    },
    async update(username, id, opts, access, policy) {
      const row = await writable(username, id, access, policy);
      if (row === null || row === 'forbidden') return row;
      const result = await store.playlists.update(row.owner, id, opts);
      if (result) changed(result);
      return result?.after ?? null;
    },
    async delete(username, id, policy) {
      const row = await writable(username, id, 'ownerOrAdmin', policy);
      if (row === null) return false;
      if (row === 'forbidden') return row;
      const deleted = await store.playlists.delete(row.owner, id);
      if (deleted) changed(deleted);
      return deleted !== null;
    },
  };
}
