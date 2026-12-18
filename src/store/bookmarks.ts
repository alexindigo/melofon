import { catalogSongRows, type SongRow } from './catalog.ts';
import { atomic, type Engine, esc, type Queries } from './engine.ts';
import { type PageWindow, pageWindowSql } from './paging.ts';
import { requireUserId } from './users.ts';

export interface BookmarkRow {
  trackId: string;
  positionMs: number;
  comment: string | null;
  createdAtMs: number;
  changedAtMs: number;
}

export type SongBookmark = BookmarkRow & { song: SongRow };

interface BookmarkSqlRow {
  track_id: string;
  position_ms: number;
  comment: string | null;
  created_ms: number;
  changed_ms: number;
}

const BOOKMARK_COLUMNS = `track_id, position_ms, comment,
  epoch_ms(created_at)::BIGINT AS created_ms,
  epoch_ms(changed_at)::BIGINT AS changed_ms`;

function bookmarkOf(row: BookmarkSqlRow): BookmarkRow {
  return {
    trackId: row.track_id,
    positionMs: Number(row.position_ms),
    comment: row.comment,
    createdAtMs: Number(row.created_ms),
    changedAtMs: Number(row.changed_ms),
  };
}

async function upsertBookmark(
  q: Queries,
  userId: string,
  trackId: string,
  positionMs: number,
  comment: string | null,
): Promise<BookmarkRow> {
  const [row] = await q.all<BookmarkSqlRow>(`INSERT INTO bookmarks
    (user_id, track_id, position_ms, comment, created_at, changed_at)
    VALUES (${esc(userId)}, ${esc(trackId)}, ${Math.trunc(positionMs)},
      ${comment === null ? 'NULL' : esc(comment)}, now(), now())
    ON CONFLICT (user_id, track_id) DO UPDATE SET
      position_ms = excluded.position_ms, comment = excluded.comment,
      changed_at = excluded.changed_at
    RETURNING ${BOOKMARK_COLUMNS}`);
  return bookmarkOf(row);
}

async function deleteBookmark(q: Queries, userId: string, trackId: string) {
  const rows = await q.all(`DELETE FROM bookmarks
    WHERE user_id = ${esc(userId)} AND track_id = ${esc(trackId)}
    RETURNING track_id`);
  return rows.length !== 0;
}

export function createBookmarksStore(engine: Engine) {
  return {
    positions(
      username: string,
      trackIds: string[],
    ): Promise<Record<string, number>> {
      if (trackIds.length === 0) return Promise.resolve({});
      return engine.exclusive(async (q) => {
        const userId = await requireUserId(q, username);
        const rows = await q.all<{ track_id: string; position_ms: number }>(
          `SELECT track_id, position_ms FROM bookmarks
           WHERE user_id = ${esc(userId)} AND track_id IN (${
            trackIds.map(esc).join(', ')
          })`,
        );
        return Object.fromEntries(
          rows.map((row) => [row.track_id, Number(row.position_ms)]),
        );
      });
    },
    list(username: string): Promise<BookmarkRow[]> {
      return atomic(engine, async (q) => {
        const userId_ = await requireUserId(q, username);
        const rows = await q.all<BookmarkSqlRow>(`SELECT ${BOOKMARK_COLUMNS}
         FROM bookmarks
         WHERE user_id = ${esc(userId_)}
         ORDER BY changed_at DESC`);
        return rows.map(bookmarkOf);
      });
    },
    set(
      username: string,
      trackId: string,
      positionMs: number,
      comment?: string,
    ): Promise<void> {
      return atomic(engine, async (q) => {
        const userId_ = await requireUserId(q, username);
        await upsertBookmark(q, userId_, trackId, positionMs, comment ?? null);
      });
    },
    remove(username: string, trackId: string): Promise<void> {
      return atomic(engine, async (q) => {
        const userId_ = await requireUserId(q, username);
        await deleteBookmark(q, userId_, trackId);
      });
    },
    page(userId: string, pageWindow: PageWindow) {
      return engine.exclusive(async (q) => {
        const visible = `FROM bookmarks
          WHERE user_id = ${esc(userId)}
          AND EXISTS (SELECT 1 FROM files WHERE id = bookmarks.track_id)`;
        const [{ total }] = await q.all<{ total: bigint }>(
          `SELECT COUNT(*) AS total ${visible}`,
        );
        const bookmarks = await q.all<BookmarkSqlRow>(
          `SELECT ${BOOKMARK_COLUMNS} ${visible}
           ORDER BY changed_at DESC, track_id ${pageWindowSql(pageWindow)}`,
        );
        if (bookmarks.length === 0) return { rows: [], total: Number(total) };
        const songs = await catalogSongRows(
          q,
          `WHERE f.id IN (${bookmarks.map((b) => esc(b.track_id)).join(', ')})`,
        );
        const byId = new Map(songs.map((song) => [song.id, song]));
        return {
          rows: bookmarks.map((row) => ({
            ...bookmarkOf(row),
            song: byId.get(row.track_id)!,
          })),
          total: Number(total),
        };
      });
    },
    setForUser(
      userId: string,
      trackId: string,
      positionMs: number,
      comment: string | null,
    ): Promise<SongBookmark | null> {
      return atomic(engine, async (q) => {
        const [song] = await catalogSongRows(q, `WHERE f.id = ${esc(trackId)}`);
        if (!song) return null;
        const row = await upsertBookmark(
          q,
          userId,
          trackId,
          positionMs,
          comment,
        );
        return { ...row, song };
      });
    },
    removeForUser(userId: string, trackId: string): Promise<boolean> {
      return atomic(engine, (q) => deleteBookmark(q, userId, trackId));
    },
  };
}
