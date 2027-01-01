import {
  atomic,
  bothWays,
  type Engine,
  esc,
  type Queries,
  type Reads,
} from './engine.ts';

export interface PodcastProgressRow {
  positionMs: number;
  isPlayed: boolean;
  changedAtMs: number;
}

/** Validate both identities inside the same slot as the eventual write. */
async function target(q: Reads, userId: string, episodeId: string) {
  const [row] = await q.all<{ duration: number | null }>(
    `SELECT e.duration FROM podcast_episodes e
     JOIN podcast_channels c ON c.id=e.channel_id
     WHERE e.id=${esc(episodeId)}
     AND EXISTS (SELECT 1 FROM users WHERE id=${esc(userId)})`,
  );
  return row
    ? { durationMs: row.duration === null ? null : Number(row.duration) * 1000 }
    : null;
}

function progressOf(row: PodcastProgressRow): PodcastProgressRow {
  return {
    positionMs: Number(row.positionMs),
    isPlayed: row.isPlayed,
    changedAtMs: Number(row.changedAtMs),
  };
}

/** v0.5.8 and older delete people and podcasts without their places. Only a
 * deletion ever removes a person or an episode: a feed, download or library
 * which is missing for now keeps its rows. */
export async function removeLeftoverProgress(q: Queries): Promise<void> {
  await q.run(`DELETE FROM podcast_progress p
    WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id=p.user_id)
    OR NOT EXISTS (SELECT 1 FROM podcast_episodes e WHERE e.id=p.episode_id)`);
}

export function createPodcastProgressStore(engine: Engine) {
  return {
    ...bothWays(engine, (read) => ({
      target: (userId: string, episodeId: string) =>
        read((q) => target(q, userId, episodeId)),
      getMany(
        userId: string,
        episodeIds: string[],
      ): Promise<Record<string, PodcastProgressRow>> {
        if (!episodeIds.length) return Promise.resolve({});
        return read(async (q) => {
          const rows = await q.all<PodcastProgressRow & { episodeId: string }>(
            `SELECT p.episode_id AS "episodeId", p.position_ms AS "positionMs",
           p.is_played AS "isPlayed", p.changed_at_ms AS "changedAtMs"
           FROM podcast_progress p
           JOIN users u ON u.id=p.user_id
           JOIN podcast_episodes e ON e.id=p.episode_id
           JOIN podcast_channels c ON c.id=e.channel_id
           WHERE p.user_id=${esc(userId)}
           AND p.episode_id IN (${episodeIds.map(esc).join(',')})`,
          );
          return Object.fromEntries(
            rows.map((row) => [row.episodeId, progressOf(row)]),
          );
        });
      },
    })),
    started(
      userId: string,
    ): Promise<(PodcastProgressRow & { episodeId: string })[]> {
      return engine.read(async (q) => {
        const rows = await q.all<PodcastProgressRow & { episodeId: string }>(
          `SELECT p.episode_id AS "episodeId", p.position_ms AS "positionMs",
           p.is_played AS "isPlayed", p.changed_at_ms AS "changedAtMs"
           FROM podcast_progress p JOIN users u ON u.id=p.user_id
           JOIN podcast_episodes e ON e.id=p.episode_id
           JOIN podcast_channels c ON c.id=e.channel_id
           WHERE p.user_id=${
            esc(userId)
          } AND p.position_ms>0 AND NOT p.is_played
           ORDER BY p.changed_at_ms DESC, p.episode_id`,
        );
        return rows.map((row) => ({
          episodeId: row.episodeId,
          ...progressOf(row),
        }));
      });
    },
    set(
      userId: string,
      episodeId: string,
      row: PodcastProgressRow,
    ): Promise<PodcastProgressRow | null> {
      return atomic(engine, async (q) => {
        if (!await target(q, userId, episodeId)) return null;
        await q.run(`INSERT INTO podcast_progress
          (user_id,episode_id,position_ms,is_played,changed_at_ms)
          VALUES (${esc(userId)},${esc(episodeId)},${row.positionMs},
            ${row.isPlayed},${row.changedAtMs})
          ON CONFLICT (user_id,episode_id) DO UPDATE SET
            position_ms=excluded.position_ms,is_played=excluded.is_played,
            changed_at_ms=excluded.changed_at_ms`);
        return { ...row };
      });
    },
  };
}
