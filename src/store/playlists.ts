import {
  atomic,
  bothWays,
  type Engine,
  esc,
  type Queries,
  type Reads,
} from './engine.ts';
import { requireUserId } from './users.ts';
import { sortKeySql } from './catalog-sql.ts';
import { catalogSongRows } from './catalog.ts';
import { type PageWindow, pageWindowSql } from './paging.ts';
import { PlaylistConflictError } from '../playlist-errors.ts';
import { replaceVisibleTracks, type StoredEntry } from '../stored-order.ts';
import { bumpPlaylistVersion } from './playlist-versions.ts';
import { idSet } from './row-sets.ts';

export interface PlaylistPageOptions {
  offset: number;
  limit: number;
  ignoredArticles?: string[];
}

export interface PlaylistPage {
  rows: PlaylistRow[];
  total: number;
}

export interface PlaylistRow {
  id: string;
  name: string;
  comment: string | null;
  ownerId: string;
  owner: string;
  public: boolean;
  createdAtMs: number;
  changedAtMs: number;
  songCount: number;
  durationMs: number;
  version: number;
}

export interface PlaylistWithTracks extends PlaylistRow {
  trackIds: string[];
}

/** What the collage of a playlist is made of. */
export interface CollageSource {
  changedAtMs: number;
  /** Of its songs, each once and in no order. */
  albumIds: string[];
}

/** Publication facts captured before commit in the exclusive store slot. */
export interface PlaylistPublication<
  Before = PlaylistWithTracks | null,
  After = PlaylistWithTracks | null,
> {
  before: Before;
  after: After;
  ownerIsAdmin: boolean;
}

export type PlaylistMutation = PlaylistPublication<
  PlaylistWithTracks,
  PlaylistWithTracks
>;

export interface PlaylistUpdate {
  name?: string;
  comment?: string | null;
  public?: boolean;
  addTrackIds?: string[];
  removeAtPositions?: number[];
  expectedVersion?: number;
}

interface PlaylistSqlRow {
  id: string;
  name: string;
  comment: string | null;
  owner_id: string;
  owner: string;
  public: boolean;
  created_ms: number;
  changed_ms: number;
  song_count: number;
  duration_ms: number | null;
  version: number;
}

function playlistOf(row: PlaylistSqlRow): PlaylistRow {
  return {
    id: row.id,
    name: row.name,
    comment: row.comment,
    ownerId: row.owner_id,
    owner: row.owner,
    public: row.public,
    createdAtMs: Number(row.created_ms),
    changedAtMs: Number(row.changed_ms),
    songCount: Number(row.song_count),
    durationMs: Number(row.duration_ms ?? 0),
    version: row.version,
  };
}

const PLAYLIST_SELECT = `
  SELECT p.id, p.name, p.comment, u.id AS owner_id, u.name AS owner, p.public, p.version,
         epoch_ms(p.created_at)::BIGINT AS created_ms,
         epoch_ms(p.changed_at)::BIGINT AS changed_ms,
         COUNT(f.id) AS song_count,
         COALESCE(SUM(f.duration_ms), 0) AS duration_ms
  FROM playlists p
  JOIN users u ON u.id = p.user_id
  LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
  LEFT JOIN files f ON f.id = pt.track_id`;

const PLAYLIST_GROUP = `GROUP BY p.id, p.name, p.comment, u.id, u.name,
  p.public, p.created_at, p.changed_at, p.version`;

async function visiblePlaylists(
  q: Reads,
  username: string | undefined,
  includePublic: boolean,
): Promise<string> {
  if (username === undefined) return 'true';
  const id = await requireUserId(q, username);
  return `(p.user_id = ${esc(id)}${includePublic ? ' OR p.public' : ''})`;
}

async function playlistSummary(q: Reads, id: string, username?: string) {
  const where = await visiblePlaylists(q, username, true);
  const [row] = await q.all<PlaylistSqlRow>(
    `${PLAYLIST_SELECT} WHERE p.id = ${esc(id)} AND ${where} ${PLAYLIST_GROUP}`,
  );
  return row ? playlistOf(row) : null;
}

async function playlistRows(q: Reads, where: string): Promise<PlaylistRow[]> {
  const rows = await q.all<PlaylistSqlRow>(
    `${PLAYLIST_SELECT} WHERE ${where} ${PLAYLIST_GROUP} ORDER BY p.name, p.id`,
  );
  return rows.map(playlistOf);
}

async function publicationReceipt<Before, After>(
  q: Queries,
  ownerId: string,
  before: Before,
  after: After,
): Promise<PlaylistPublication<Before, After>> {
  const [owner] = await q.all<{ role: string }>(
    `SELECT role FROM users WHERE id = ${esc(ownerId)}`,
  );
  if (!owner) throw new Error('unknown playlist owner');
  return { before, after, ownerIsAdmin: owner.role === 'admin' };
}

async function trackIdsOf(q: Reads, playlistId: string): Promise<string[]> {
  const rows = await q.all<{ track_id: string }>(
    `SELECT pt.track_id FROM playlist_tracks pt JOIN files f ON f.id = pt.track_id
       WHERE pt.playlist_id = ${esc(playlistId)} ORDER BY pt.position`,
  );
  return rows.map((r) => r.track_id);
}

/** Every entry in its order, also those whose song is not in the catalog. */
function storedEntries(q: Queries, playlistId: string) {
  return q.all<StoredEntry & Record<string, unknown>>(
    `SELECT pt.track_id AS "trackId", f.id IS NOT NULL AS visible
       FROM playlist_tracks pt LEFT JOIN files f ON f.id = pt.track_id
       WHERE pt.playlist_id = ${esc(playlistId)} ORDER BY pt.position`,
  );
}

async function rewriteTracks(
  q: Queries,
  playlistId: string,
  trackIds: string[],
): Promise<void> {
  await q.run(
    `DELETE FROM playlist_tracks WHERE playlist_id = ${esc(playlistId)}`,
  );
  for (let i = 0; i < trackIds.length; i++) {
    await q.run(
      `INSERT INTO playlist_tracks (playlist_id, position, track_id)
         VALUES (${esc(playlistId)}, ${i}, ${esc(trackIds[i])})`,
    );
  }
}

async function getOwned(
  q: Reads,
  userId_: string,
  id: string,
): Promise<PlaylistWithTracks | null> {
  const rows = await q.all<PlaylistSqlRow>(
    `${PLAYLIST_SELECT}
       WHERE p.id = ${esc(id)} AND p.user_id = ${esc(userId_)}
         ${PLAYLIST_GROUP}`,
  );
  const row = rows[0];
  if (!row) return null;
  return { ...playlistOf(row), trackIds: await trackIdsOf(q, id) };
}

async function playlistForWrite(
  q: Queries,
  ownerId: string,
  id: string,
  expectedVersion?: number,
) {
  const before = await getOwned(q, ownerId, id);
  if (
    before && expectedVersion !== undefined &&
    before.version !== expectedVersion
  ) {
    throw new PlaylistConflictError(before.version);
  }
  return before;
}

export async function migratePlaylistVersion(q: Queries): Promise<void> {
  await q.run(
    'ALTER TABLE playlists ADD COLUMN IF NOT EXISTS version BIGINT DEFAULT 0',
  );
  await q.run('ALTER TABLE playlists ALTER COLUMN version SET NOT NULL');
}

export function createPlaylistsStore(engine: Engine) {
  return {
    ...bothWays(engine, (read) => ({
      find(id: string, username?: string): Promise<PlaylistWithTracks | null> {
        return read(async (q) => {
          const row = await playlistSummary(q, id, username);
          return row && { ...row, trackIds: await trackIdsOf(q, id) };
        });
      },
    })),
    containingSong(
      songId: string,
      opts: PlaylistPageOptions,
      username?: string,
      includePublic = false,
    ): Promise<PlaylistPage | null> {
      return engine.read(async (q) => {
        if (
          !(await q.all(`SELECT id FROM files WHERE id = ${esc(songId)}`))
            .length
        ) {
          return null;
        }
        const userId_ = username === undefined
          ? null
          : await requireUserId(q, username);
        const eligible = `EXISTS (
          SELECT 1 FROM playlist_tracks member
          WHERE member.playlist_id = p.id AND member.track_id = ${esc(songId)}
        ) AND ${
          userId_ === null
            ? 'true'
            : `(p.user_id = ${esc(userId_)}${
              includePublic ? ' OR p.public' : ''
            })`
        }`;
        const [{ total }] = await q.all<{ total: number }>(
          `SELECT COUNT(*) AS total FROM playlists p WHERE ${eligible}`,
        );
        const rows = await q.all<PlaylistSqlRow>(`${PLAYLIST_SELECT}
          WHERE ${eligible}
          ${PLAYLIST_GROUP}
          ORDER BY ${sortKeySql('p.name', opts.ignoredArticles)}, p.id
          LIMIT ${Math.max(0, Math.trunc(opts.limit))}
          OFFSET ${Math.max(0, Math.trunc(opts.offset))}`);
        return { rows: rows.map(playlistOf), total: Number(total) };
      });
    },
    list(username?: string, includePublic = false): Promise<PlaylistRow[]> {
      return engine.read(async (q) => {
        const where = await visiblePlaylists(q, username, includePublic);
        return playlistRows(q, where);
      });
    },
    listOwnedBy(userId: string): Promise<PlaylistRow[]> {
      return engine.read((q) => playlistRows(q, `p.user_id = ${esc(userId)}`));
    },
    getOwnedBy(userId: string, id: string): Promise<PlaylistWithTracks | null> {
      return engine.read((q) => getOwned(q, userId, id));
    },
    page(pageWindow: PageWindow, username?: string): Promise<PlaylistPage> {
      return engine.read(async (q) => {
        const where = await visiblePlaylists(q, username, true);
        const [{ total }] = await q.all<{ total: bigint }>(
          `SELECT COUNT(*) AS total FROM playlists p WHERE ${where}`,
        );
        const rows = await q.all<PlaylistSqlRow>(
          `${PLAYLIST_SELECT} WHERE ${where} ${PLAYLIST_GROUP}
           ORDER BY p.name, p.id ${pageWindowSql(pageWindow)}`,
        );
        return { rows: rows.map(playlistOf), total: Number(total) };
      });
    },
    /** `username`: only if this person may see it. */
    summary: (id: string, username?: string) =>
      engine.read((q) => playlistSummary(q, id, username)),
    /** Whose these playlists are, and whether everybody sees them. */
    owners(
      ids: readonly string[],
    ): Promise<{ id: string; ownerId: string; public: boolean }[]> {
      return engine.exclusive((q) =>
        q.all(`SELECT id, user_id AS "ownerId", public FROM playlists
          WHERE id IN (${idSet(ids)}) ORDER BY id`)
      );
    },
    /** Unknown playlists have no entry, nor have those which this person may
     * not see: nothing more is read of them. */
    collageSources(
      ids: readonly string[],
      username?: string,
    ): Promise<Map<string, CollageSource>> {
      if (ids.length === 0) return Promise.resolve(new Map());
      return engine.read(async (q) => {
        const visible = await q.all<{ id: string; changedAtMs: number }>(
          `SELECT p.id, epoch_ms(p.changed_at)::BIGINT AS "changedAtMs"
           FROM playlists p WHERE p.id IN (${idSet(ids)})
           AND ${await visiblePlaylists(q, username, true)}`,
        );
        const sources = new Map<string, CollageSource>(
          visible.map(({ id, changedAtMs }) => [
            id,
            { changedAtMs: Number(changedAtMs), albumIds: [] },
          ]),
        );
        if (sources.size === 0) return sources;
        for (
          const { id, albumId } of await q.all<{ id: string; albumId: string }>(
            `SELECT DISTINCT pt.playlist_id AS id, f.album_id AS "albumId"
             FROM playlist_tracks pt JOIN files f ON f.id = pt.track_id
             WHERE pt.playlist_id IN (${idSet([...sources.keys()])})
             AND f.album_id IS NOT NULL`,
          )
        ) sources.get(id)!.albumIds.push(albumId);
        return sources;
      });
    },
    songPage(id: string, pageWindow: PageWindow, username?: string) {
      return engine.read(async (q) => {
        const where = await visiblePlaylists(q, username, true);
        const [playlist] = await q.all<{ version: number }>(
          `SELECT p.version FROM playlists p WHERE p.id = ${
            esc(id)
          } AND ${where}`,
        );
        if (!playlist) return null;
        const tracks = `playlist_tracks pt ON pt.track_id = f.id
          WHERE pt.playlist_id = ${esc(id)}`;
        const [{ total }] = await q.all<{ total: bigint }>(
          `SELECT COUNT(*) AS total FROM files f JOIN ${tracks}`,
        );
        const rows = await catalogSongRows(
          q,
          `JOIN ${tracks} ORDER BY pt.position ${pageWindowSql(pageWindow)}`,
        );
        return { rows, total: Number(total), version: playlist.version };
      });
    },
    get(username: string, id: string): Promise<PlaylistWithTracks | null> {
      return engine.exclusive(async (q) =>
        getOwned(q, await requireUserId(q, username), id)
      );
    },
    create(
      username: string,
      name: string,
      trackIds: string[],
      public_ = false,
      comment: string | null = null,
    ): Promise<PlaylistPublication<null, PlaylistWithTracks>> {
      return engine.exclusive(async (q) => {
        const userId_ = await requireUserId(q, username);
        const id = crypto.randomUUID();
        await q.run('BEGIN TRANSACTION');
        try {
          await q.run(
            `INSERT INTO playlists (id, user_id, name, created_at, changed_at, public, comment)
           VALUES (${esc(id)}, ${esc(userId_)}, ${
              esc(name)
            }, now(), now(), ${public_}, ${
              comment === null ? 'NULL' : esc(comment)
            })`,
          );
          await rewriteTracks(q, id, trackIds);
          const after = (await getOwned(q, userId_, id))!;
          const receipt = await publicationReceipt(q, userId_, null, after);
          await q.run('COMMIT');
          return receipt;
        } catch (err) {
          await q.run('ROLLBACK');
          throw err;
        }
      });
    },
    setTracks(
      username: string,
      id: string,
      trackIds: string[],
      public_?: boolean,
      expectedVersion?: number,
    ): Promise<PlaylistMutation | null> {
      return atomic(engine, async (q) => {
        const userId_ = await requireUserId(q, username);
        const before = await playlistForWrite(q, userId_, id, expectedVersion);
        if (before === null) return null;
        await rewriteTracks(
          q,
          id,
          replaceVisibleTracks(await storedEntries(q, id), trackIds),
        );
        if (public_ !== undefined) {
          await q.run(
            `UPDATE playlists SET public = ${public_} WHERE id = ${esc(id)}`,
          );
        }
        await bumpPlaylistVersion(q, id);
        const after = (await getOwned(q, userId_, id))!;
        return await publicationReceipt(q, userId_, before, after);
      });
    },
    update(
      username: string,
      id: string,
      opts: PlaylistUpdate,
    ): Promise<PlaylistMutation | null> {
      return atomic(engine, async (q) => {
        const userId_ = await requireUserId(q, username);
        const existing = await playlistForWrite(
          q,
          userId_,
          id,
          opts.expectedVersion,
        );
        if (existing === null) return null;
        if (opts.name !== undefined) {
          await q.run(
            `UPDATE playlists SET name = ${esc(opts.name)} WHERE id = ${
              esc(id)
            }`,
          );
        }
        if (opts.comment !== undefined) {
          await q.run(
            `UPDATE playlists SET comment = ${
              opts.comment === null ? 'NULL' : esc(opts.comment)
            } WHERE id = ${esc(id)}`,
          );
        }
        if (opts.public !== undefined) {
          await q.run(
            `UPDATE playlists SET public = ${opts.public} WHERE id = ${
              esc(id)
            }`,
          );
        }
        // Resolve visible indices and edit the stored occurrences in this one
        // exclusive transaction. Orphans stay at their original relative place.
        const occurrences = await storedEntries(q, id);
        let trackIds = occurrences.map((r) => r.trackId);
        if (opts.removeAtPositions !== undefined) {
          const drop = new Set(opts.removeAtPositions);
          let visibleIndex = 0;
          trackIds = occurrences.filter((row) =>
            !row.visible || !drop.has(visibleIndex++)
          ).map((row) => row.trackId);
        }
        if (opts.addTrackIds !== undefined) {
          trackIds = [...trackIds, ...opts.addTrackIds];
        }
        if (
          opts.removeAtPositions !== undefined ||
          opts.addTrackIds !== undefined
        ) {
          await rewriteTracks(q, id, trackIds);
        }
        await bumpPlaylistVersion(q, id);
        const after = (await getOwned(q, userId_, id))!;
        return await publicationReceipt(q, userId_, existing, after);
      });
    },
    delete(
      username: string,
      id: string,
      expectedVersion?: number,
    ): Promise<PlaylistPublication<PlaylistWithTracks, null> | null> {
      return atomic(engine, async (q) => {
        const userId_ = await requireUserId(q, username);
        const before = await playlistForWrite(q, userId_, id, expectedVersion);
        if (before === null) return null;
        await q.run(
          `DELETE FROM playlist_tracks WHERE playlist_id = ${esc(id)}`,
        );
        await q.run(`DELETE FROM playlists WHERE id = ${esc(id)}`);
        return await publicationReceipt(q, userId_, before, null);
      });
    },
  };
}
