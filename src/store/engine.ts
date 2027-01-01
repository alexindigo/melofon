// The single DuckDB owner. Public operations own an entire exclusive slot,
// except a `read` which finds that slot taken.
import * as duckdb from '@duckdb/node-api';
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, fsyncSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { type Log, scopedLog } from '../logging.ts';
import { upgradeCandidates } from './candidates.ts';
import { upgradeUsers } from './users.ts';
import { upgradeClientQueues } from './clientqueue.ts';
import { upgradeNowPlaying } from './nowplaying.ts';
import { upgradeHatData } from './hat-data.ts';
import { migrate } from './migrations.ts';
import { removeLeftoverProgress } from './podcast-progress.ts';
import { initializeCatalogRevision } from './catalog-revision.ts';
import { acquireHeartbeat } from '../heartbeat.ts';
import { createTurns } from '../turns.ts';
import { type Ask, createReadViews } from './read-views.ts';

// Debug spans behind MELOFON_DEBUG_LOG_REQUEST (plans/diag-request-trace):
// [db] begin/end for run + runAndReadAll — sql truncated to the verb plus
// the first identifier, never bind values, `qinflight` shows concurrent
// queries on the single connection, and a begin with qinflight>1 logs
// `overlap` (the stall the plan is hunting).

// Loose superset of the two wrapped method shapes (values/types args ride
// along untyped; the span never inspects them — never-log-bind-values).
type QueryFn = (sql: string, ...rest: unknown[]) => Promise<unknown>;

export function instrumentConn(
  conn: duckdb.DuckDBConnection,
  log: Log = scopedLog('db'),
): void {
  let qinflight = 0;
  const wrap = (fn: QueryFn): QueryFn => {
    return (sql, ...rest) => {
      qinflight++;
      if (qinflight > 1) log.event('db_overlap', { qinflight });
      log.event('db_begin', { sql, qinflight });
      const started = performance.now();
      return fn.apply(conn, [sql, ...rest]).finally(() => {
        qinflight--;
        const waitMs = Math.round(performance.now() - started);
        log.event('db_end', { sql, waitMs });
      });
    };
  };
  const asRun = conn.run.bind(conn) as unknown as QueryFn;
  const asReadAll = conn.runAndReadAll.bind(conn) as unknown as QueryFn;
  conn.run = wrap(asRun) as unknown as duckdb.DuckDBConnection['run'];
  conn.runAndReadAll = wrap(
    asReadAll,
  ) as unknown as duckdb.DuckDBConnection['runAndReadAll'];
}

export function esc(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** What a `read` may do. */
export interface Reads {
  all<T = Record<string, unknown>>(
    sql: string,
    values?: duckdb.DuckDBValue[],
  ): Promise<T[]>;
  rawAll<T = Record<string, unknown>>(sql: string): Promise<T[]>;
}

export interface Queries extends Reads {
  run(sql: string): Promise<void>;
  prepare(sql: string): ReturnType<duckdb.DuckDBConnection['prepare']>;
  /** Runs once the whole slot has succeeded, never for a rolled-back one. */
  afterCommit(announce: () => void): void;
}

export interface Engine {
  exclusive<T>(fn: (q: Queries) => Promise<T>): Promise<T>;
  /** For reads that somebody waits for. While a write has the slot, or waits
   * for it, `fn` sees the last committed state, which includes every write that
   * has resolved. It may run a second time, in the slot, so it does nothing but
   * read. Reads do not overtake each other on the way: requests which arrive
   * one after the other and read before they write keep their order. */
  read<T>(fn: (q: Reads) => Promise<T>): Promise<T>;
  /** Without them the first reader beside a stuck write would wait for it.
   * Never fails: then reads take their turn in the slot. */
  openViews(): Promise<void>;
  /** Attempt once now; retain failures for a successful write or final close. */
  retainWrite(write: (q: Queries) => Promise<void>): void;
  ping(): Promise<void>;
  health(): { ok: boolean; waitingMs?: number };
  close(): Promise<void>;
}

/** COMMIT also covers prepared statements inside the store's atomic writers. */
function writesStore(sql: string): boolean {
  return /^\s*(INSERT|UPDATE|DELETE|REPLACE|MERGE|CREATE|ALTER|DROP|TRUNCATE|COPY|COMMIT)\b/i
    .test(sql);
}

const WRITE_AFTER_WITH =
  /\b(INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO|UPDATE\s+\S+(\s+AS)?(\s+\w+)?\s+SET)\b/i;

/** Without what is quoted, since a text or name can say anything. A quote
 * within it is written twice, which looks like two of them side by side. */
function withoutQuoted(sql: string): string {
  return sql.replace(
    /'[^']*'|"[^"]*"/g,
    (found) => found[0] === "'" ? "''" : 'name',
  );
}

/** Told by its first word. Whatever is unknown counts as a write. */
export function onlyReads(sql: string): boolean {
  const verb = /^\s*(\w+)/.exec(sql)?.[1].toUpperCase();
  return verb === 'SELECT' ||
    (verb === 'WITH' && !WRITE_AFTER_WITH.test(withoutQuoted(sql)));
}

function refuseWrite(sql: string): void {
  if (!onlyReads(sql)) throw new Error('A read cannot write');
}

/** Nothing that the views have to follow. */
function leavesViews(sql: string): boolean {
  return onlyReads(sql) || /^\s*(BEGIN|ROLLBACK|CHECKPOINT)\b/i.test(sql);
}

/** Reads which serve people and writers alike. Whoever acts on the answer, for
 * example writes it back or replaces a file, takes those `forWriting`: they
 * wait for their turn behind every write that was accepted before. */
export function bothWays<R extends object>(
  engine: Engine,
  reads: (read: Engine['read']) => R,
): R & { forWriting: R } {
  return {
    ...reads((fn) => engine.read(fn)),
    forWriting: reads((fn) => engine.exclusive(fn)),
  };
}

// The test seam resolves an engine without putting raw access on Store.
const engines = new WeakMap<object, Engine>();

export function registerStore(store: object, engine: Engine): void {
  engines.set(store, engine);
}

export function engineForTesting(store: object): Engine {
  const engine = engines.get(store);
  if (!engine) throw new Error('Unknown store');
  return engine;
}

function plain(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, plain(v)]),
    );
  }
  return value;
}

/** So many rows are converted before others get a turn. */
const ROWS_AT_ONCE = 1000;

/** Converts rows which are there already. For many of them that takes longer
 * than their query, and nobody else could do anything meanwhile. */
export async function convertInTurns<T>(
  count: number,
  row: (at: number) => T,
): Promise<T[]> {
  const turn = createTurns(ROWS_AT_ONCE);
  const rows: T[] = [];
  for (let at = 0; at < count; at++) {
    rows.push(row(at));
    await turn();
  }
  return rows;
}

/** The answer is complete, so a write in between changes nothing in it. */
async function plainRows(
  answer: duckdb.DuckDBResultReader,
): Promise<unknown[]> {
  const count = answer.currentRowCount;
  if (count <= ROWS_AT_ONCE) {
    return plain(answer.getRowObjectsJS()) as unknown[];
  }
  const convert = duckdb.JSDuckDBValueConverter;
  const names = answer.deduplicatedColumnNames();
  const types = answer.columnTypes();
  return await convertInTurns(count, (at) => {
    const row: Record<string, unknown> = {};
    for (const [column, name] of names.entries()) {
      row[name] = plain(
        convert(answer.value(column, at), types[column], convert),
      );
    }
    return row;
  });
}

/** Rows as the store uses them. `check` comes before every query. */
function reads(
  ask: Ask<duckdb.DuckDBValue[], duckdb.DuckDBResultReader>,
  check: (sql: string) => void,
): Reads {
  return {
    async all<T>(sql: string, values?: duckdb.DuckDBValue[]): Promise<T[]> {
      check(sql);
      return await plainRows(await ask(sql, values)) as T[];
    },
    async rawAll<T>(sql: string): Promise<T[]> {
      check(sql);
      return (await ask(sql)).getRowObjects() as T[];
    },
  };
}

/** Multi-statement operations commit or roll back while holding one slot. */
export function atomic<T>(
  engine: Engine,
  fn: (q: Queries) => Promise<T>,
  beforeCommit?: () => void,
): Promise<T> {
  return engine.exclusive(async (q) => {
    await q.run('BEGIN TRANSACTION');
    try {
      const result = await fn(q);
      beforeCommit?.();
      await q.run('COMMIT');
      return result;
    } catch (error) {
      await q.run('ROLLBACK');
      throw error;
    }
  });
}

export async function openEngine(
  dataDir: string,
  opts: { debugLogQueries?: boolean; log?: Log } = {},
): Promise<Engine> {
  const heartbeat = acquireHeartbeat();
  try {
    return await openNativeEngine(dataDir, opts, heartbeat);
  } catch (error) {
    heartbeat[Symbol.dispose]();
    throw error;
  }
}

/** What DuckDB writes for a database without any tables: three headers. */
const EMPTY_SIZE = 3 * 4096;

/** A kill while DuckDB creates a file leaves one which it can never open. Let
 * it create the empty database elsewhere and copy that into place, so that a
 * file below full size is known to be unfinished and holds nothing yet.
 * The lock ends with its process. Only its owner writes either file, and no
 * file is ever replaced, so starts at the same moment cannot harm each other. */
async function createDatabase(
  conn: duckdb.DuckDBConnection,
  path: string,
): Promise<void> {
  try {
    if ((await Deno.stat(path)).size >= EMPTY_SIZE) return;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  using file = await Deno.open(path, { read: true, write: true, create: true });
  await file.lock(true);
  if ((await file.stat()).size >= EMPTY_SIZE) return;
  const staging = `${path}.new`;
  try {
    await Deno.remove(staging);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  await conn.run(`ATTACH ${esc(staging)} AS melofon`);
  await conn.run('DETACH melofon');
  const empty = await Deno.readFile(staging);
  await Deno.remove(staging);
  // The last byte completes the file, once all others are safely on disk.
  await file.write(empty.subarray(0, -1));
  await file.sync();
  await file.write(empty.subarray(-1));
  await file.sync();
  const directory = openSync(dirname(path), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

/** Attach the file to an in-memory instance instead of opening it directly.
 * DuckDB replays the WAL while it opens a file, and replaying an ALTER on a
 * table with a computed default (nextval, current_timestamp) needs a default
 * database, which a directly opened file does not have yet. */
async function attachDatabase(
  conn: duckdb.DuckDBConnection,
  path: string,
  log: Log,
): Promise<void> {
  await createDatabase(conn, path);
  try {
    await conn.run(`ATTACH ${esc(path)} AS melofon`);
  } catch (error) {
    if (error instanceof Error && error.message.includes('replaying WAL')) {
      log.event('database_unreadable', {
        database: path,
        wal: `${path}.wal`,
        error,
      });
    }
    throw error;
  }
  await conn.run('USE melofon');
}

function databasePath(dataDir: string): string {
  return `${dataDir}/melofon.duckdb`;
}

async function sizeOf(path: string): Promise<number> {
  try {
    return (await Deno.stat(path)).size;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return 0;
    throw error;
  }
}

/** Open the household's database, replaying whatever a kill left in its WAL. */
export async function openDatabase(
  dataDir: string,
  log: Log,
): Promise<
  { instance: duckdb.DuckDBInstance; conn: duckdb.DuckDBConnection }
> {
  await Deno.mkdir(dataDir, { recursive: true });
  const path = databasePath(dataDir);
  const instance = await duckdb.DuckDBInstance.create(':memory:', {
    // Large queries spill beside the database, not into the working directory.
    temp_directory: `${path}.tmp`,
  });
  let conn: duckdb.DuckDBConnection | undefined;
  try {
    conn = await instance.connect();
    await attachDatabase(conn, path, log);
    return { instance, conn };
  } catch (error) {
    try {
      conn?.closeSync();
    } finally {
      instance.closeSync();
    }
    throw error;
  }
}

async function openNativeEngine(
  dataDir: string,
  opts: { debugLogQueries?: boolean; log?: Log },
  heartbeat: Disposable,
): Promise<Engine> {
  const log = opts.log ?? scopedLog('db');
  const { instance, conn } = await openDatabase(dataDir, log);
  // Bind to the unmodified connection: runAndReadAll internally calls this.run.
  // Instrument external entries only, not that driver-internal recursion.
  const queriesOf = (conn: duckdb.DuckDBConnection) => {
    const queries = {
      run: conn.run.bind(conn),
      runAndReadAll: conn.runAndReadAll.bind(conn),
    };
    if (opts.debugLogQueries === true) {
      instrumentConn(queries as duckdb.DuckDBConnection, opts.log);
    }
    return queries;
  };
  const queries = queriesOf(conn);
  let tail: Promise<unknown> = Promise.resolve();
  let closing = false;
  let closed: Promise<void> | undefined;
  let started: number | undefined;
  let pending = 0;
  type RetainedWrite = (q: Queries) => Promise<void>;
  const retained = new Set<RetainedWrite>();
  const slots = new AsyncLocalStorage<{
    active: boolean;
    attempted: Set<RetainedWrite>;
  }>();
  const enterSlot = () => {
    const slot = { active: true, attempted: new Set<RetainedWrite>() };
    const check = () => {
      if (!slot.active) {
        throw new Error('Store query used outside its exclusive slot');
      }
    };
    return { slot, check };
  };

  // Without a reader there are no views, and DuckDB checkpoints by itself.
  let viewsWanted = false;
  /** Reads which took the slot. No write is ever ahead of them. */
  let readsInSlot = 0;
  let lastReadInSlot: Promise<unknown> = Promise.resolve();
  const reading = new Set<Promise<unknown>>();
  const views = createReadViews(
    connectView,
    (error) => log.event('database_view_failed', { error }),
  );
  const walPath = `${databasePath(dataDir)}.wal`;
  /** The size of the WAL from which on we checkpoint instead of DuckDB. From
   * twice that on it gives way to nobody. */
  let walLimit: number | undefined;
  let checkpointing = false;
  let checkpointFailing = false;

  /** Beside an open transaction DuckDB's automatic checkpoints either do not
   * come, or never give space in the file back. Ours follow a renewal. */
  async function takeOverCheckpoints(): Promise<number> {
    const setting = await queries.runAndReadAll(
      `SELECT parse_formatted_bytes(current_setting('checkpoint_threshold'))
        ::DOUBLE AS size`,
    );
    await queries.run("SET GLOBAL checkpoint_threshold = '1TB'");
    return setting.getRowObjectsJS()[0].size as number;
  }

  async function connectView() {
    walLimit ??= await takeOverCheckpoints();
    const view = await instance.connect();
    try {
      await view.run('USE melofon');
    } catch (error) {
      view.closeSync();
      throw error;
    }
    return { ...queriesOf(view), closeSync: () => view.closeSync() };
  }

  /** Once, until one succeeds. Closing the database is a checkpoint, too. */
  function checkpointFailed(error: unknown): void {
    if (closing || checkpointFailing) return;
    checkpointFailing = true;
    log.event('database_checkpoint_failed', { error });
  }

  /** In a slot of its own, so that the write before it is answered first. */
  function checkpoint(): void {
    if (checkpointing) return;
    checkpointing = true;
    void exclusive(async (q) => {
      // DuckDB refuses beside a transaction which began before an UPDATE, as
      // those of replaced views. The current one is newer than every write.
      if (!await views.settled()) {
        // A later write tries again. But with readers who overlap all the time
        // none would find a gap: then the writes wait for those inside.
        if (await sizeOf(walPath) <= 2 * walLimit!) return;
        await views.emptied();
        await views.settled();
      }
      // They may all have left since the last renewal, which found no room.
      if (!views.open()) await views.renew();
      await q.run('CHECKPOINT');
      checkpointFailing = false;
    }).catch(checkpointFailed).finally(() => checkpointing = false);
  }

  /** The end of a slot, before anybody hears of its result. */
  async function followWrites(changed: boolean): Promise<void> {
    if (!viewsWanted || closing) return;
    if (changed || !views.open()) await views.renew();
    if (!changed || walLimit === undefined) return;
    try {
      if (await sizeOf(walPath) > walLimit) checkpoint();
    } catch (error) {
      checkpointFailed(error);
    }
  }

  async function retryRetained(
    q: Queries,
    writes: Iterable<RetainedWrite> = [...retained],
  ): Promise<void> {
    const slot = slots.getStore()!;
    // One pass per trigger, including when the accepted work itself writes.
    for (const write of writes) {
      if (!retained.has(write) || slot.attempted.has(write)) continue;
      slot.attempted.add(write);
      try {
        await write(q);
        // Keep refusal markers through any earlier captured publications.
        q.afterCommit(function releaseRetainedWrite() {
          retained.delete(write);
        });
      } catch (error) {
        log.event('persistence_failed', { error });
      }
    }
  }

  function retainWrite(write: RetainedWrite): void {
    if (closing) throw new Error('Store is closed');
    retained.add(write);
    void engine.exclusive((q) => retryRetained(q, [write]))
      .catch(function retainedWriteFailed(error) {
        log.event('persistence_failed', { error });
      });
  }

  function exclusive<T>(fn: (q: Queries) => Promise<T>): Promise<T> {
    if (slots.getStore()?.active) {
      return Promise.reject(
        new Error('Nested store operation inside an exclusive slot'),
      );
    }
    if (closing) return Promise.reject(new Error('Store is closed'));
    return takeSlot(fn);
  }

  function takeSlot<T>(fn: (q: Queries) => Promise<T>): Promise<T> {
    pending++;
    const result = tail.then(() => {
      started = performance.now();
      const { slot, check } = enterSlot();
      let wrote = false;
      let changed = false;
      const announcements: (() => void)[] = [];
      const begin = (sql: string) => {
        check();
        changed ||= !leavesViews(sql);
      };
      const q: Queries = {
        async run(sql) {
          begin(sql);
          await queries.run(sql);
          if (writesStore(sql)) wrote = true;
        },
        ...reads(async (sql, values) => {
          const result = await queries.runAndReadAll(sql, values);
          if (writesStore(sql)) wrote = true;
          return result;
        }, begin),
        prepare(sql) {
          begin(sql);
          return conn.prepare(sql);
        },
        afterCommit(announce) {
          check();
          announcements.push(announce);
        },
      };
      return slots.run(slot, async () => {
        try {
          const result = await fn(q);
          if (wrote) await retryRetained(q);
          return result;
        } finally {
          slot.active = false;
        }
      }).finally(() => followWrites(changed)).then((result) => {
        for (const announce of announcements) announce();
        return result;
      });
    }).finally(() => {
      started = undefined;
      pending--;
    });
    tail = result.catch(() => {});
    return result;
  }

  function read<T>(fn: (q: Reads) => Promise<T>): Promise<T> {
    if (slots.getStore()?.active) {
      return Promise.reject(
        new Error('Nested store operation inside an exclusive slot'),
      );
    }
    if (closing) return Promise.reject(new Error('Store is closed'));
    viewsWanted = true;
    const answer = pending === readsInSlot
      ? readInTurn(fn)
      : lastReadInSlot.then(() => readPastSlot(fn));
    const done = answer.catch(() => {}).finally(() => reading.delete(done));
    reading.add(done);
    return answer;
  }

  /** Behind other reads at most. */
  function readInTurn<T>(fn: (q: Reads) => Promise<T>): Promise<T> {
    let counts = true;
    readsInSlot++;
    // Before the slot is free. Later, the next read could take a write for it.
    const left = () => {
      if (counts) readsInSlot--;
      counts = false;
    };
    const answer = engine.exclusive((q) => readInSlot(fn, q).finally(left))
      .finally(left);
    lastReadInSlot = answer.catch(() => {});
    return answer;
  }

  async function readInSlot<T>(
    fn: (q: Reads) => Promise<T>,
    q: Queries,
  ): Promise<T> {
    return await fn({
      all: async (sql, values) => (refuseWrite(sql), await q.all(sql, values)),
      rawAll: async (sql) => (refuseWrite(sql), await q.rawAll(sql)),
    });
  }

  async function readPastSlot<T>(fn: (q: Reads) => Promise<T>): Promise<T> {
    const past = await views.read(async (ask) => {
      const { slot, check } = enterSlot();
      try {
        return await slots.run(slot, () =>
          fn(reads(ask, (sql) => {
            check();
            refuseWrite(sql);
          })));
      } finally {
        slot.active = false;
      }
    });
    if (past) return past.value;
    // It was let in before the store began to close.
    const enter = closing ? takeSlot : engine.exclusive;
    return await enter((q) => readInSlot(fn, q));
  }

  function closeNative(): void {
    try {
      conn.closeSync();
    } finally {
      try {
        instance.closeSync();
      } finally {
        heartbeat[Symbol.dispose]();
      }
    }
  }

  function close(): Promise<void> {
    if (slots.getStore()?.active) {
      return Promise.reject(
        new Error('Cannot close store inside an exclusive slot'),
      );
    }
    if (!closed) {
      if (pending === 0 && retained.size === 0 && !viewsWanted) {
        closing = true;
        try {
          closeNative();
          closed = Promise.resolve();
        } catch (error) {
          closed = Promise.reject(error);
        }
      } else {
        // Admit one final pass behind all accepted work, then fence intake.
        const flushed = engine.exclusive((q) => retryRetained(q));
        closing = true;
        closed = flushed.finally(async () => {
          // A connection closed with a query in it ends the process.
          await Promise.all(reading);
          await views.close();
        }).finally(closeNative);
      }
    }
    return closed;
  }

  function health(): { ok: boolean; waitingMs?: number } {
    return {
      ok: !closing,
      ...(started === undefined
        ? {}
        : { waitingMs: Math.max(0, Math.floor(performance.now() - started)) }),
    };
  }

  const engine: Engine = {
    exclusive,
    read,
    async openViews() {
      try {
        await engine.read((q) => q.all('SELECT 1'));
      } catch (error) {
        log.event('database_view_failed', { error });
      }
    },
    retainWrite,
    ping: () => exclusive((q) => q.run('SELECT 1')),
    health,
    close,
  };
  try {
    // Read the file before acquiring the slot: no filesystem work in the queue.
    const schema = await Deno.readTextFile(
      new URL('./schema.sql', import.meta.url),
    );
    const conflicts = await exclusive(async (q) => {
      for (const statement of schema.split(';')) {
        if (statement.trim() !== '') await q.run(statement);
      }
      await upgradeCandidates(q, schema);
      await upgradeUsers(q);
      await upgradeClientQueues(q, schema);
      await upgradeNowPlaying(q);
      await upgradeHatData(q, schema);
      await initializeCatalogRevision(q);
      const conflicts = await migrate(q);
      // At every start: an older version may have run in between.
      await removeLeftoverProgress(q);
      // Schema changes never wait in the WAL next to the household's writes.
      await q.run('CHECKPOINT');
      return conflicts;
    });
    for (const userId of conflicts) {
      log.event('user_name_collision', { userId });
    }
  } catch (error) {
    await close();
    throw error;
  }
  return engine;
}
