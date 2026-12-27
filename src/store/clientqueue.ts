import { atomic, type Engine, esc, type Queries } from './engine.ts';
import { readUser, requireUserId } from './users.ts';
import { UserError } from '../user-errors.ts';
import { QueueConflictError } from '../playback-errors.ts';
import { replaceSavedQueue, visibleQueuePlace } from '../saved-queue.ts';
import type { StoredEntry } from '../stored-order.ts';

export interface PlayQueueRow {
  trackIds: string[];
  currentIndex: number;
  positionMs: number;
  changedAtMs: number;
  changedBy: string | null;
}

export interface SavedQueueSnapshot {
  queue: PlayQueueRow | null;
  version: number;
}

interface QueueInput {
  trackIds: string[];
  currentIndex?: number;
  positionMs?: number;
  changedBy?: string;
  expectedVersion?: number;
}

/** Upgrade kept queues once, preserving the first occurrence of a legacy id. */
export async function upgradeClientQueues(
  q: Queries,
  schema: string,
): Promise<void> {
  const columns = await q.all<{ name: string }>(
    "PRAGMA table_info('play_queues')",
  );
  if (!columns.some((column) => column.name === 'current_id')) return;
  const definition = schema.split(';').find((sql) =>
    /CREATE TABLE IF NOT EXISTS play_queues\s*\(/.test(sql)
  );
  if (!definition) throw new Error('Missing canonical play queue schema');
  await q.run('BEGIN TRANSACTION');
  try {
    await q.run('ALTER TABLE play_queues RENAME TO play_queues_before_index');
    await q.run(definition);
    await q.run(`INSERT INTO play_queues
      (user_id, current_index, position_ms, changed_at, track_ids, changed_by)
      SELECT user_id, coalesce(list_position(track_ids, current_id) - 1, 0),
        coalesce(position_ms, 0), changed_at, track_ids, changed_by
      FROM play_queues_before_index`);
    await q.run('DROP TABLE play_queues_before_index');
    await q.run('COMMIT');
  } catch (error) {
    await q.run('ROLLBACK');
    throw error;
  }
}

async function readStoredQueue(
  q: Queries,
  userId: string,
): Promise<PlayQueueRow | null> {
  const rows = await q.all<{
    current_index: number;
    position_ms: number | null;
    changed_ms: number;
    track_ids: string[];
    changed_by: string | null;
  }>(`SELECT current_index, position_ms,
                epoch_ms(changed_at)::BIGINT AS changed_ms, track_ids,
                changed_by
         FROM play_queues WHERE user_id = ${esc(userId)}`);
  const row = rows[0];
  if (!row || row.track_ids.length === 0) return null;
  return {
    trackIds: row.track_ids,
    currentIndex: row.current_index,
    positionMs: Number(row.position_ms ?? 0),
    changedAtMs: Number(row.changed_ms),
    changedBy: row.changed_by,
  };
}

async function storedEntries(
  q: Queries,
  trackIds: string[],
): Promise<StoredEntry[]> {
  if (!trackIds.length) return [];
  const present = new Set((await q.all<{ id: string }>(
    `SELECT id FROM files WHERE id IN (${trackIds.map(esc).join(', ')})`,
  )).map(({ id }) => id));
  return trackIds.map((trackId) => ({
    trackId,
    visible: present.has(trackId),
  }));
}

async function readQueue(
  q: Queries,
  userId: string,
): Promise<PlayQueueRow | null> {
  const stored = await readStoredQueue(q, userId);
  if (!stored) return null;
  const entries = await storedEntries(q, stored.trackIds);
  const place = visibleQueuePlace(entries, stored);
  return place && {
    ...stored,
    ...place,
    trackIds: entries.filter(({ visible }) => visible).map(({ trackId }) =>
      trackId
    ),
  };
}

async function readQueueVersion(q: Queries, userId: string): Promise<number> {
  const [row] = await q.all<{ version: number }>(
    `SELECT version FROM play_queue_versions WHERE user_id = ${esc(userId)}`,
  );
  return Number(row?.version ?? 0);
}

async function readSnapshot(
  q: Queries,
  userId: string,
): Promise<SavedQueueSnapshot> {
  return {
    queue: await readQueue(q, userId),
    version: await readQueueVersion(q, userId),
  };
}

async function writeQueue(q: Queries, userId: string, queue: QueueInput) {
  const version = await readQueueVersion(q, userId);
  if (
    queue.expectedVersion !== undefined && queue.expectedVersion !== version
  ) {
    throw new QueueConflictError(version);
  }
  const previous = await readStoredQueue(q, userId);
  if (
    queue.trackIds.length && (!Number.isInteger(queue.currentIndex ?? 0) ||
      (queue.currentIndex ?? 0) < 0 ||
      (queue.currentIndex ?? 0) >= queue.trackIds.length)
  ) throw new RangeError('Current queue index is out of range');
  const contents = replaceSavedQueue(
    await storedEntries(q, previous?.trackIds ?? []),
    previous ?? { currentIndex: 0, positionMs: 0 },
    {
      trackIds: queue.trackIds,
      currentIndex: queue.currentIndex ?? 0,
      positionMs: queue.positionMs ?? 0,
    },
  );
  await writeQueueContents(q, userId, { ...queue, ...contents });
  await q.run(`INSERT INTO play_queue_versions (user_id, version)
    VALUES (${esc(userId)}, ${version + 1})
    ON CONFLICT (user_id) DO UPDATE SET version = excluded.version`);
  return version + 1;
}

async function writeQueueContents(
  q: Queries,
  userId: string,
  queue: QueueInput,
) {
  if (queue.trackIds.length === 0) {
    await q.run(`DELETE FROM play_queues WHERE user_id = ${esc(userId)}`);
    return;
  }
  const current = queue.currentIndex ?? 0;
  if (
    !Number.isInteger(current) || current < 0 ||
    current >= queue.trackIds.length
  ) {
    throw new RangeError('Current queue index is out of range');
  }
  const position = queue.positionMs === undefined
    ? '0'
    : String(Math.trunc(queue.positionMs));
  const changedBy = queue.changedBy === undefined
    ? 'NULL'
    : esc(queue.changedBy);
  const trackIds = `[${queue.trackIds.map(esc).join(', ')}]`;
  await q.run(`INSERT INTO play_queues
           (user_id, current_index, position_ms, changed_at, track_ids,
            changed_by)
         VALUES (${esc(userId)}, ${current}, ${position}, now(), ${trackIds},
                 ${changedBy})
         ON CONFLICT (user_id) DO UPDATE SET
            current_index = excluded.current_index,
           position_ms = excluded.position_ms,
           changed_at = excluded.changed_at,
           track_ids = excluded.track_ids,
            changed_by = excluded.changed_by`);
}

export function createClientQueueStore(engine: Engine) {
  const listeners = new Set<(userId: string) => void>();
  async function visibleTracks(q: Queries) {
    const rows = await q.all<{ id: string }>(`SELECT DISTINCT f.id FROM files f
      JOIN (SELECT DISTINCT unnest(track_ids) AS id FROM play_queues) pq ON pq.id = f.id`);
    return new Set(rows.map(({ id }) => id));
  }
  return {
    /** Catalog composition: versions and publication belong to the same commit. */
    async trackVisibilityIn(q: Queries, change: () => Promise<void>) {
      const before = await visibleTracks(q);
      await change();
      const after = await visibleTracks(q);
      const changed = [...before.symmetricDifference(after)];
      if (!changed.length) return;
      const owners = await q.all<{ user_id: string }>(
        `SELECT user_id FROM play_queues
        WHERE list_has_any(track_ids, [${changed.map(esc).join(', ')}])`,
      );
      for (const { user_id } of owners) {
        await q.run(`INSERT INTO play_queue_versions (user_id, version)
          VALUES (${esc(user_id)}, 1)
          ON CONFLICT (user_id) DO UPDATE SET version = play_queue_versions.version + 1`);
      }
      q.afterCommit(() => {
        for (const { user_id } of owners) {
          for (const listener of listeners) listener(user_id);
        }
      });
    },
    onVisibilityChanged(listener: (userId: string) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: (username: string) =>
      atomic(
        engine,
        async (q) => readQueue(q, await requireUserId(q, username)),
      ),
    getByUserId: (id: string) => atomic(engine, (q) => readSnapshot(q, id)),
    save: (username: string, queue: QueueInput) =>
      atomic(engine, async (q) => {
        const id = await requireUserId(q, username);
        await writeQueue(q, id, queue);
        return id;
      }),
    saveByUserId: (id: string, queue: QueueInput) =>
      atomic(engine, async (q) => {
        if (!await readUser(q, id)) throw new UserError('not_found');
        const version = await writeQueue(q, id, queue);
        return { queue: await readQueue(q, id), version };
      }),
  };
}
