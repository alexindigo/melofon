import { atomic, type Engine, esc, type Queries } from './engine.ts';
import type { EntityType } from './candidates.ts';

export interface LookupInput {
  plugin: string;
  entityType: EntityType;
  entityId: string;
  factsHash: string;
  mode: 'missing' | 'all';
}
export interface LookupJob extends LookupInput {
  id: string;
  state: 'waiting' | 'active' | 'done' | 'failed';
  attempts: number;
  lastError: string | null;
  queuedAtMs: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  notBeforeMs: number;
}
export type LookupOutcome =
  | { state: 'done' }
  | { state: 'failed'; error: string }
  | {
    state: 'waiting';
    notBeforeMs: number;
    error?: string;
    countAttempt?: boolean;
  };

const projection =
  `id, plugin, entity_type AS entityType, entity_id AS entityId,
  facts_hash AS factsHash, mode, state, attempts, last_error AS lastError,
  epoch_ms(queued_at) AS queuedAtMs, epoch_ms(started_at) AS startedAtMs,
  epoch_ms(finished_at) AS finishedAtMs, epoch_ms(not_before) AS notBeforeMs`;

async function insertJobs(
  q: Queries,
  jobs: LookupInput[],
): Promise<string[]> {
  const ids: string[] = [];
  for (const job of jobs) {
    const match = `plugin = ${esc(job.plugin)} AND entity_type = ${
      esc(job.entityType)
    }
      AND entity_id = ${esc(job.entityId)} AND facts_hash = ${
      esc(job.factsHash)
    }`;
    const states = job.mode === 'all'
      ? "('waiting', 'active')"
      : "('waiting', 'active', 'done')";
    if (
      (await q.all(
        `SELECT 1 FROM lookup_jobs WHERE ${match} AND state IN ${states} LIMIT 1`,
      )).length
    ) continue;
    const id = crypto.randomUUID();
    await q.run(`INSERT INTO lookup_jobs
      (id, plugin, entity_type, entity_id, facts_hash, mode, state, queued_at, not_before, updated_at)
      VALUES (${esc(id)}, ${esc(job.plugin)}, ${esc(job.entityType)}, ${
      esc(job.entityId)
    },
        ${esc(job.factsHash)}, ${
      esc(job.mode)
    }, 'waiting', now(), now(), now())`);
    ids.push(id);
  }
  return ids;
}

/** The work of a failed job turned out to be done. */
export function completeFailedLookup(q: Queries, id: string): Promise<void> {
  return q.run(`UPDATE lookup_jobs SET state = 'done', last_error = NULL,
    finished_at = now(), updated_at = now()
    WHERE id = ${esc(id)} AND state = 'failed'`);
}

export function createLookupsStore(engine: Engine) {
  const listeners = new Set<(plugin: string) => void>();
  /** Store-internal composition: the queue remains the sole lookup_jobs writer,
   * so no caller can add work without announcing it. */
  async function enqueueIn(
    q: Queries,
    jobs: LookupInput[],
  ): Promise<string[]> {
    const ids = await insertJobs(q, jobs);
    if (ids.length) {
      const plugins = new Set(jobs.map((job) => job.plugin));
      q.afterCommit(() => {
        for (const plugin of plugins) {
          for (const listener of [...listeners]) listener(plugin);
        }
      });
    }
    return ids;
  }
  return {
    enqueueIn,
    enqueue(jobs: LookupInput[]): Promise<string[]> {
      return atomic(engine, (q) => enqueueIn(q, jobs));
    },
    /** Called with the plugin whenever committed jobs were added for it. */
    onEnqueued(listener: (plugin: string) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** When the plugin's earliest waiting job may run, in epoch milliseconds. */
    nextDue(plugin: string): Promise<number | null> {
      return engine.exclusive(async (q) => {
        const [{ due }] = await q.all<{ due: number | null }>(
          `SELECT epoch_ms(min(not_before)) AS due FROM lookup_jobs
          WHERE plugin = ${esc(plugin)} AND state = 'waiting'`,
        );
        return due;
      });
    },
    claimNext(plugin: string, nowMs = Date.now()): Promise<LookupJob | null> {
      return atomic(engine, async (q) => {
        const rows = await q.all<{ id: string }>(`SELECT id FROM lookup_jobs
          WHERE plugin = ${
          esc(plugin)
        } AND state = 'waiting' AND epoch_ms(not_before) <= ${nowMs}
          ORDER BY queued_at, seq LIMIT 1`);
        if (!rows.length) return null;
        const id = esc(rows[0].id);
        await q.run(
          `UPDATE lookup_jobs SET state = 'active', attempts = attempts + 1,
          started_at = now(), finished_at = NULL, updated_at = now() WHERE id = ${id}`,
        );
        return (await q.all<LookupJob>(
          `SELECT ${projection} FROM lookup_jobs WHERE id = ${id}`,
        ))[0];
      });
    },
    /** Only active jobs finish. Retry-later uses countAttempt=false (not a failed attempt). */
    finish(id: string, outcome: LookupOutcome): Promise<void> {
      return engine.exclusive((q) =>
        q.run(`UPDATE lookup_jobs SET state = ${esc(outcome.state)},
        updated_at = now(),
        last_error = ${
          'error' in outcome && outcome.error !== undefined
            ? esc(outcome.error)
            : 'NULL'
        },
        finished_at = ${outcome.state === 'waiting' ? 'NULL' : 'now()'},
        ${
          outcome.state === 'waiting'
            ? `not_before = to_timestamp(${outcome.notBeforeMs} / 1000.0),`
            : ''
        }
        attempts = attempts ${
          outcome.state === 'waiting' && outcome.countAttempt === false
            ? '- 1'
            : '+ 0'
        }
        WHERE id = ${esc(id)} AND state = 'active'`)
      );
    },
    resetActive(): Promise<void> {
      return engine.exclusive((q) =>
        q.run(`UPDATE lookup_jobs SET state = 'waiting',
        started_at = NULL, finished_at = NULL, not_before = now(), updated_at = now()
        WHERE state = 'active'`)
      );
    },
    /** Absolute cutoff in epoch milliseconds. Failed jobs are retained. */
    purgeDone(olderThanMs: number): Promise<void> {
      return engine.exclusive((q) =>
        q.run(`DELETE FROM lookup_jobs WHERE state = 'done'
        AND finished_at < to_timestamp(${olderThanMs} / 1000.0)`)
      );
    },
    stats(plugin: string): Promise<Record<LookupJob['state'], number>> {
      return engine.exclusive(async (q) => {
        const result = { waiting: 0, active: 0, done: 0, failed: 0 };
        for (
          const row of await q.all<{ state: LookupJob['state']; n: number }>(
            `SELECT state, count(*) AS n FROM lookup_jobs WHERE plugin = ${
              esc(plugin)
            } GROUP BY state`,
          )
        ) result[row.state] = row.n;
        return result;
      });
    },
  };
}
