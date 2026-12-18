// app.bookmarks: per-user playback-position bookmarks, kept across scans.
import type { Store } from './store/index.ts';
import type { BookmarkRow, SongBookmark } from './store/bookmarks.ts';
import type { Notify } from './notify.ts';
import type { PageWindow } from './store/paging.ts';
export type { BookmarkRow } from './store/bookmarks.ts';

export interface Bookmarks {
  /** Newest-changed first. */
  list(username: string): Promise<BookmarkRow[]>;
  /** Upsert: created_at survives updates, changed_at moves. */
  set(
    username: string,
    trackId: string,
    positionMs: number,
    comment?: string,
  ): Promise<void>;
  remove(username: string, trackId: string): Promise<void>;
  page(userId: string, pageWindow: PageWindow): Promise<{
    rows: SongBookmark[];
    total: number;
  }>;
  setForUser(
    userId: string,
    trackId: string,
    positionMs: number,
    comment: string | null,
  ): Promise<SongBookmark | null>;
  removeForUser(userId: string, trackId: string): Promise<boolean>;
}

export function createBookmarks(store: Store, notify?: Notify): Bookmarks {
  function publish(userId: string, trackId: string) {
    notify?.emit(['bookmarks'], { bookmarks: [trackId] }, { userId });
  }
  return {
    ...store.bookmarks,
    async setForUser(userId, trackId, positionMs, comment) {
      const row = await store.bookmarks.setForUser(
        userId,
        trackId,
        positionMs,
        comment,
      );
      if (row) publish(userId, trackId);
      return row;
    },
    async removeForUser(userId, trackId) {
      const removed = await store.bookmarks.removeForUser(userId, trackId);
      if (removed) publish(userId, trackId);
      return removed;
    },
  };
}
