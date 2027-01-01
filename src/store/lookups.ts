import { createAnnouncer } from './announcer.ts';
import { atomic, type Engine, esc, type Queries } from './engine.ts';
import type { EntityType } from './candidates.ts';
import type { CatalogChanges } from './catalog-changes.ts';
import { followCatalog, missedCatalogWrites } from './catalog-revision.ts';
import { idSet, type Row, rowSets } from './row-sets.ts';
import type { ReferenceName, ReferenceType } from '../reference-types.ts';
import { needsAnswer, readReferenceFacts } from './reference.ts';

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

/** Items to look at: everything a source could be asked about, or a library
 * whose albums wait until it can be written to. */
export type LookType = EntityType | 'library';
export interface Look {
  id: string;
  /** Empty stands for every source. */
  plugins: string[];
  /** For songs: only a scan asks which has read it, so its facts are fresh. */
  scanned: boolean;
}
/** What was read at once. Later additions are not part of it. */
export interface LookBatch {
  type: LookType;
  looks: Look[];
  upTo: number;
}
/** What a source was when everything was last looked at for it. */
export interface LookupSource {
  plugin: string;
  version: string;
  configuration: string;
  owes: boolean;
}
/** Earlier results which don't count any more when a source is new. */
export type Forgotten = 'nothing' | 'failures' | 'answers';

/** These jobs publish a decision. They are no lookups, and their outcome is
 * shown with the proposal. */
export const PUBLISHER = 'core.unify';

const projection =
  `id, plugin, entity_type AS entityType, entity_id AS entityId,
  facts_hash AS factsHash, mode, state, attempts, last_error AS lastError,
  epoch_ms(queued_at) AS queuedAtMs, epoch_ms(started_at) AS startedAtMs,
  epoch_ms(finished_at) AS finishedAtMs, epoch_ms(not_before) AS notBeforeMs`;

const jobKey = (job: LookupInput) =>
  JSON.stringify([job.plugin, job.entityType, job.entityId, job.factsHash]);

/** Adds the jobs which are not there yet. One that only looks for something
 * missing isn't repeated either while its answer is kept, also a failure. */
async function insertJobs(
  q: Queries,
  jobs: LookupInput[],
): Promise<string[]> {
  if (!jobs.length) return [];
  const known = await q.all<LookupInput & { state: LookupJob['state'] }>(
    `SELECT DISTINCT plugin, entity_type AS entityType, entity_id AS entityId,
      facts_hash AS factsHash, state FROM lookup_jobs
    WHERE entity_id IN (${idSet([...new Set(jobs.map((j) => j.entityId))])})`,
  );
  const kept = new Set(known.map(jobKey));
  const running = new Set(
    known.filter(({ state }) => state === 'waiting' || state === 'active')
      .map(jobKey),
  );
  const rows: (Row & { id: string })[] = [];
  for (const job of jobs) {
    const key = jobKey(job);
    if ((job.mode === 'all' ? running : kept).has(key)) continue;
    kept.add(key);
    running.add(key);
    rows.push({
      id: crypto.randomUUID(),
      plugin: job.plugin,
      entity_type: job.entityType,
      entity_id: job.entityId,
      facts_hash: job.factsHash,
      mode: job.mode,
      state: 'waiting',
    });
  }
  await (await rowSets(q, ['lookup_jobs'])).append('lookup_jobs', rows, {
    queued_at: 'now()',
    not_before: 'now()',
    updated_at: 'now()',
  });
  return rows.map(({ id }) => id);
}

interface LookReason {
  /** One source is asked, instead of every one. */
  plugin?: string;
  /** The table of the songs which a scan has just read. */
  read?: string;
}

/** `selected` gives the ids as a query. */
const look = (
  type: LookType,
  selected: string,
  { plugin = '', read }: LookReason = {},
) =>
  `INSERT INTO lookup_looks (entity_type, entity_id, plugin, scanned)
  SELECT ${esc(type)}, id, ${esc(plugin)},
    ${read && type === 'song' ? `id IN (SELECT id FROM ${read})` : 'false'}
  FROM (${selected}) items(id)`;

const olderThan = (cutoffMs: number) =>
  `finished_at < to_timestamp(${cutoffMs} / 1000.0)`;

/** Whatever a removed job was about may still be missing. */
async function removeLookups(q: Queries, where: string): Promise<void> {
  const lookups = `plugin <> ${esc(PUBLISHER)} AND (${where})`;
  await q.run(
    `INSERT INTO lookup_looks (entity_type, entity_id, plugin, scanned)
    SELECT DISTINCT entity_type, entity_id, '', false FROM lookup_jobs
    WHERE ${lookups}`,
  );
  await q.run(`DELETE FROM lookup_jobs WHERE ${lookups}`);
}

/** Why a save waits without having been tried. Shown with its proposal. */
export const FILES_MOVING =
  'Waiting until the files of this library have finished moving';

/** The work of a failed job turned out to be done. */
export function completeFailedLookup(q: Queries, id: string): Promise<void> {
  return q.run(`UPDATE lookup_jobs SET state = 'done', last_error = NULL,
    finished_at = now(), updated_at = now()
    WHERE id = ${esc(id)} AND state = 'failed'`);
}

/** Without jobs for which the item is looked at again. It changed since it was
 * taken from the list, so they may mix how it was and how it is now. */
async function stillValid(
  q: Queries,
  type: LookType,
  jobs: LookupInput[],
): Promise<LookupInput[]> {
  if (!jobs.length) return jobs;
  const looks = await q.all<{ id: string; plugin: string }>(
    `SELECT DISTINCT entity_id AS id, plugin FROM lookup_looks
    WHERE entity_type = ${esc(type)}
      AND entity_id IN (${idSet([...new Set(jobs.map((j) => j.entityId))])})`,
  );
  const again = new Set(looks.map(({ id, plugin }) => `${plugin} ${id}`));
  return jobs.filter(({ plugin, entityId }) =>
    !again.has(` ${entityId}`) && !again.has(`${plugin} ${entityId}`)
  );
}

export function createLookupsStore(engine: Engine) {
  const listeners = new Set<(plugin: string) => void>();
  const looks = createAnnouncer();
  /** Store-internal composition: the queue remains the sole lookup_jobs writer,
   * so no caller can add work without announcing it. */
  async function enqueueIn(
    q: Queries,
    jobs: LookupInput[],
  ): Promise<string[]> {
    const ids = await insertJobs(q, jobs);
    if (ids.length) announceDue(q, new Set(jobs.map((job) => job.plugin)));
    return ids;
  }
  function announceDue(q: Queries, plugins: Iterable<string>) {
    q.afterCommit(() => {
      for (const plugin of plugins) {
        for (const listener of [...listeners]) listener(plugin);
      }
    });
  }
  /** A scan names the table of what it has `read`. It tells of its end itself:
   * only then everything which it found is stored. */
  async function lookAtIn(
    q: Queries,
    { songs = [], albums = [], artists = [] }: Partial<CatalogChanges>,
    read?: string,
  ): Promise<void> {
    if (read === undefined && songs.length + albums.length + artists.length) {
      looks.announce(q);
    }
    for (
      const [type, ids] of [
        ['album', albums],
        ['artist', artists],
        ['song', songs],
      ] as const
    ) if (ids.length) await q.run(look(type, idSet(ids), { read }));
  }
  async function lookAtAllIn(
    q: Queries,
    reason: LookReason,
  ): Promise<void> {
    for (
      const [type, table] of [
        ['album', 'albums'],
        ['artist', 'artists'],
        ['song', 'files'],
      ] as const
    ) await q.run(look(type, `SELECT id FROM ${table} ORDER BY id`, reason));
  }
  return {
    // Every reason to look at something is recorded in the slot of its cause.
    lookAtIn,
    /** At the whole library, also at songs which a scan could not read. */
    lookAtAllIn,
    /** Called whenever somebody other than a scan had a reason. */
    onLook: looks.listen,
    /** At the songs in `table`, and at their albums and artists. */
    async lookAtScannedIn(q: Queries, table: string): Promise<void> {
      const albums = `SELECT DISTINCT album_id FROM ${table}
        WHERE album_id IS NOT NULL`;
      await q.run(look('album', albums));
      await q.run(look(
        'artist',
        `SELECT artist_id FROM ${table} WHERE artist_id IS NOT NULL
        UNION SELECT album_artist_id FROM albums
          WHERE id IN (${albums}) AND album_artist_id IS NOT NULL
        UNION SELECT json_extract_string(credit, '$.artist.id')
          FROM ${table}, UNNEST(json_extract(tag_details, '$.credits[*]'))
            AS c(credit)`,
      ));
      await q.run(look('song', `SELECT id FROM ${table}`, { read: table }));
    },
    /** At the albums of a library. */
    async lookAtLibraryIn(q: Queries, id: string): Promise<void> {
      await q.run(
        look('album', `SELECT id FROM albums WHERE library_id = ${esc(id)}`),
      );
      looks.announce(q);
    },
    /** The items which have waited longest. */
    looks(type: LookType, limit: number): Promise<LookBatch> {
      return engine.exclusive(async (q) => {
        const rows = await q.all<Look & { last: number }>(
          `SELECT entity_id AS id, list(DISTINCT plugin) AS plugins,
            bool_and(scanned) AS scanned, max(seq) AS last
          FROM lookup_looks WHERE entity_type = ${esc(type)}
          GROUP BY entity_id ORDER BY min(seq) LIMIT ${limit}`,
        );
        return {
          type,
          looks: rows.map(({ last: _, ...look }) => look),
          upTo: Math.max(0, ...rows.map((row) => row.last)),
        };
      });
    },
    /** The items were looked at: these jobs follow from it, and the albums of
     * these libraries have to wait. */
    finishLooks(
      { type, looks, upTo }: LookBatch,
      jobs: LookupInput[] = [],
      unwritable: string[] = [],
    ): Promise<void> {
      return atomic(engine, async (q) => {
        await q.run(`DELETE FROM lookup_looks WHERE entity_type = ${esc(type)}
          AND seq <= ${upTo} AND entity_id IN (${
          idSet(looks.map(({ id }) => id))
        })`);
        if (unwritable.length) {
          await q.run(look(
            'library',
            `${idSet(unwritable)} EXCEPT SELECT entity_id FROM lookup_looks
            WHERE entity_type = 'library'`,
          ));
        }
        await enqueueIn(q, await stillValid(q, type, jobs));
      });
    },
    /** Libraries whose albums wait. All of them: one which stays read-only
     * must not hide another. */
    waitingLibraries(): Promise<string[]> {
      return engine.exclusive(async (q) =>
        (await q.all<{ id: string }>(
          `SELECT DISTINCT entity_id AS id FROM lookup_looks
          WHERE entity_type = 'library'`,
        )).map((row) => row.id)
      );
    },
    /** A library can be written to, or is gone. */
    finishWaiting(id: string): Promise<void> {
      return atomic(engine, async (q) => {
        await q.run(`DELETE FROM lookup_looks
          WHERE entity_type = 'library' AND entity_id = ${esc(id)}`);
        await q.run(
          look('album', `SELECT id FROM albums WHERE library_id = ${esc(id)}`),
        );
      });
    },
    /** No source which works takes items of these types. */
    dropLooks(types: EntityType[]): Promise<void> {
      if (!types.length) return Promise.resolve();
      return engine.exclusive((q) =>
        q.run(`DELETE FROM lookup_looks
          WHERE entity_type IN (${types.map(esc).join(', ')})`)
      );
    },
    sources(): Promise<LookupSource[]> {
      return engine.exclusive((q) =>
        q.all<LookupSource>(
          'SELECT plugin, version, configuration, owes FROM lookup_sources',
        )
      );
    },
    /** This source has to look at the whole library, as it is now. */
    beginSource(
      { plugin, version, configuration }: Omit<LookupSource, 'owes'>,
      forget: Forgotten,
    ): Promise<void> {
      return atomic(engine, async (q) => {
        if (forget !== 'nothing') {
          await q.run(`DELETE FROM lookup_jobs WHERE plugin = ${esc(plugin)}
            AND state IN (${
            forget === 'answers' ? "'done', 'failed'" : "'failed'"
          })`);
        }
        await q.run(
          `INSERT INTO lookup_sources VALUES (${esc(plugin)}, ${
            esc(version)
          }, ${esc(configuration)}, false)
          ON CONFLICT (plugin) DO UPDATE SET version = excluded.version,
            configuration = excluded.configuration, owes = false`,
        );
        await lookAtAllIn(q, { plugin });
      });
    },
    /** A release without this list may have written the catalog in between. Then
     * every source missed something. One which is not known yet looks at
     * everything anyway. */
    async catchUp(): Promise<void> {
      if (
        !await engine.exclusive((q) => missedCatalogWrites(q, 'lookups'))
      ) return;
      await atomic(engine, async (q) => {
        await q.run('UPDATE lookup_sources SET owes = true');
        await followCatalog(q, 'lookups');
      });
    },
    /** These sources miss what is looked at from now on. */
    pauseSources(sources: Omit<LookupSource, 'owes'>[]): Promise<void> {
      if (!sources.length) return Promise.resolve();
      return engine.exclusive((q) =>
        q.run(
          `INSERT INTO lookup_sources VALUES ${
            sources.map(({ plugin, version, configuration }) =>
              `(${esc(plugin)}, ${esc(version)}, ${esc(configuration)}, true)`
            ).join(', ')
          } ON CONFLICT (plugin) DO UPDATE SET version = excluded.version,
            configuration = excluded.configuration, owes = true`,
        )
      );
    },
    /** Failures from before the cutoff make room for another attempt, if the
     * item still needs one. */
    retryFailures(cutoffMs: number): Promise<void> {
      return atomic(
        engine,
        (q) => removeLookups(q, `state = 'failed' AND ${olderThan(cutoffMs)}`),
      );
    },
    enqueueIn,
    enqueue(jobs: LookupInput[]): Promise<string[]> {
      return atomic(engine, (q) => enqueueIn(q, jobs));
    },
    /** Asks sources about one item, unless they have answered since the cutoff.
     * Whoever saw that an answer was missing may have looked before it was
     * stored, so that is decided here once more. */
    enqueueReference(
      type: ReferenceType,
      id: string,
      jobs: readonly (LookupInput & { names: readonly ReferenceName[] })[],
      cutoffMs: number,
    ): Promise<string[]> {
      return atomic(engine, async (q) => {
        const facts = await readReferenceFacts(q, type, id);
        return await enqueueIn(
          q,
          jobs.filter(({ plugin, names }) =>
            needsAnswer(facts, plugin, names, cutoffMs)
          ),
        );
      });
    },
    /** Files have finished moving: saves which waited for that may run now. */
    async releaseSavesIn(q: Queries): Promise<void> {
      const released = await q.all(
        `UPDATE lookup_jobs SET not_before = now(), updated_at = now()
        WHERE plugin = ${esc(PUBLISHER)} AND state = 'waiting'
          AND last_error = ${esc(FILES_MOVING)} RETURNING id`,
      );
      if (released.length) announceDue(q, [PUBLISHER]);
    },
    /** Called with the plugin whenever committed jobs of it became due. */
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
    /** Removes what finished before the cutoff, in epoch milliseconds, and
     * failures which a later job has replaced. A failed publication stays as
     * long as its proposal refers to it. */
    purgeFinished(olderThanMs: number): Promise<void> {
      return atomic(engine, async (q) => {
        const unused = `(plugin <> ${esc(PUBLISHER)} OR state = 'done'
          OR id NOT IN (SELECT publication_job_id FROM candidates
            WHERE publication_job_id IS NOT NULL))`;
        await q.run(`DELETE FROM lookup_jobs WHERE state = 'failed'
          AND ${unused} AND EXISTS (SELECT 1 FROM lookup_jobs later
            WHERE later.plugin = lookup_jobs.plugin
              AND later.entity_type = lookup_jobs.entity_type
              AND later.entity_id = lookup_jobs.entity_id
              AND later.facts_hash = lookup_jobs.facts_hash
              AND later.seq > lookup_jobs.seq)`);
        const finished = `state IN ('done', 'failed') AND ${
          olderThan(olderThanMs)
        }`;
        await removeLookups(q, finished);
        await q.run(`DELETE FROM lookup_jobs WHERE plugin = ${esc(PUBLISHER)}
          AND ${finished} AND ${unused}`);
      });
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
