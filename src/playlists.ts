// src/playlists.ts — app.playlists owns visibility and edit/delete policy.
// The store keeps occurrences and resolves visible indices atomically.
import type { Store } from './store/index.ts';
import type { Notify } from './notify.ts';
import type { PageWindow } from './store/paging.ts';
import type {
  CollageSource,
  PlaylistPage,
  PlaylistPageOptions,
  PlaylistPublication,
  PlaylistRow,
  PlaylistUpdate,
  PlaylistWithTracks,
} from './store/playlists.ts';
export type { PlaylistRow, PlaylistWithTracks } from './store/playlists.ts';

export interface Playlists {
  /** Current own/public visibility (admins see all), paged before returning. */
  containingSong(
    username: string,
    songId: string,
    opts: PlaylistPageOptions,
  ): Promise<PlaylistPage | null>;
  /** Own-only view for username-based callers. */
  list(username: string): Promise<PlaylistRow[]>;
  /** Stable-account own-only access, including for admins and missing users. */
  listOwnedBy(userId: string): Promise<PlaylistRow[]>;
  getOwnedBy(userId: string, id: string): Promise<PlaylistWithTracks | null>;
  visible(
    username: string,
    forUsername?: string,
  ): Promise<PlaylistRow[] | null | 'forbidden'>;
  get(username: string, id: string): Promise<PlaylistWithTracks | null>;
  summary(username: string, id: string): Promise<PlaylistRow | null>;
  page(username: string, pageWindow: PageWindow): Promise<PlaylistPage | null>;
  /** Tells everybody who sees them that the pictures of these playlists, which a
   * list may have left out, are ready. */
  pictured(ids: readonly string[]): Promise<void>;
  /** What the collages of these playlists are made of. Those which this person
   * may not see have no entry. */
  collageSources(
    username: string,
    ids: readonly string[],
  ): Promise<Map<string, CollageSource>>;
  songPage(username: string, id: string, pageWindow: PageWindow): ReturnType<
    Store['playlists']['songPage']
  >;
  create(
    username: string,
    name: string,
    trackIds: string[],
    public_?: boolean,
    comment?: string | null,
  ): Promise<PlaylistWithTracks>;
  /** Replace the visible track list (Subsonic createPlaylist-by-playlistId).
   * Entries missing from the catalog stay in their places. */
  setTracks(
    username: string,
    id: string,
    trackIds: string[],
    public_?: boolean,
    access?: 'ownerOrAdmin',
    expectedVersion?: number,
  ): Promise<PlaylistWithTracks | null | 'forbidden'>;
  /** Metadata edits + incremental adds/removes (Subsonic updatePlaylist). */
  update(
    username: string,
    id: string,
    opts: PlaylistUpdate,
    access?: 'ownerOrAdmin',
  ): Promise<PlaylistWithTracks | null | 'forbidden'>;
  delete(
    username: string,
    id: string,
    expectedVersion?: number,
  ): Promise<boolean | 'forbidden'>;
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
  /** Asks with the rights of this person: admins see everything. */
  async function visibleRow<T extends PlaylistRow>(
    username: string,
    id: string,
    find: (id: string, username?: string) => Promise<T | null>,
  ): Promise<T | null> {
    const user = await store.users.profile(username);
    if (user === null) return null;
    return await find(id, user.role === 'admin' ? undefined : username);
  }
  function get(username: string, id: string) {
    return visibleRow(username, id, store.playlists.find);
  }
  async function writable(
    username: string,
    id: string,
    access?: 'ownerOrAdmin',
  ) {
    const row = await visibleRow(
      username,
      id,
      store.playlists.forWriting.find,
    );
    if (row === null || row.owner === username) return row;
    if (
      access === 'ownerOrAdmin' &&
      (await store.users.profile(username))?.role === 'admin'
    ) return row;
    return 'forbidden' as const;
  }
  return {
    async containingSong(username, songId, opts) {
      const user = await store.users.profile(username);
      if (user === null) return null;
      return await store.playlists.containingSong(
        songId,
        opts,
        user.role === 'admin' ? undefined : username,
        true,
      );
    },
    list: (username) => store.playlists.list(username),
    listOwnedBy: (userId) => store.playlists.listOwnedBy(userId),
    getOwnedBy: (userId, id) => store.playlists.getOwnedBy(userId, id),
    async visible(username, forUsername) {
      const user = await store.users.profile(username);
      if (user === null) return null;
      if (forUsername !== undefined) {
        if (user.role !== 'admin') return 'forbidden';
        if (await store.users.profile(forUsername) === null) return null;
        return await store.playlists.list(forUsername, true);
      }
      return await store.playlists.list(
        user.role === 'admin' ? undefined : username,
        true,
      );
    },
    get,
    summary: (username, id) =>
      visibleRow(username, id, store.playlists.summary),
    async page(username, pageWindow) {
      const user = await store.users.profile(username);
      return user && store.playlists.page(
        pageWindow,
        user.role === 'admin' ? undefined : username,
      );
    },
    async pictured(ids) {
      if (!notify) return;
      const tell = (
        rows: { id: string }[] = [],
        audience: Parameters<Notify['emit']>[2],
      ) => {
        const playlists = rows.map(({ id }) => id);
        if (playlists.length) {
          notify.emit(['playlists'], { playlists }, audience);
        }
      };
      const { open, hidden = [] } = Object.groupBy(
        await store.playlists.owners(ids),
        (row) => row.public ? 'open' : 'hidden',
      );
      tell(open, 'all');
      for (const [userId, own] of Map.groupBy(hidden, (row) => row.ownerId)) {
        tell(own, { userId });
      }
      tell(hidden, 'admins');
    },
    async collageSources(username, ids) {
      const user = await store.users.profile(username);
      return user === null ? new Map() : await store.playlists.collageSources(
        ids,
        user.role === 'admin' ? undefined : username,
      );
    },
    async songPage(username, id, pageWindow) {
      const user = await store.users.profile(username);
      return user && store.playlists.songPage(
        id,
        pageWindow,
        user.role === 'admin' ? undefined : username,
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
    async setTracks(username, id, trackIds, public_, access, expectedVersion) {
      const row = await writable(username, id, access);
      if (row === null || row === 'forbidden') return row;
      const result = await store.playlists.setTracks(
        row.owner,
        id,
        trackIds,
        public_,
        expectedVersion,
      );
      if (result) changed(result);
      return result?.after ?? null;
    },
    async update(username, id, opts, access) {
      const row = await writable(username, id, access);
      if (row === null || row === 'forbidden') return row;
      const result = await store.playlists.update(row.owner, id, opts);
      if (result) changed(result);
      return result?.after ?? null;
    },
    async delete(username, id, expectedVersion) {
      const row = await writable(username, id, 'ownerOrAdmin');
      if (row === null) return false;
      if (row === 'forbidden') return row;
      const deleted = await store.playlists.delete(
        row.owner,
        id,
        expectedVersion,
      );
      if (deleted) changed(deleted);
      return deleted !== null;
    },
  };
}
