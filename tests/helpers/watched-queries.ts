import { AsyncLocalStorage } from 'node:async_hooks';
import type { Engine, Queries, Reads } from '../../src/store/engine.ts';

export interface QueryWatcher {
  /** May throw instead of asking. */
  before?(sql: string): void;
  /** Rows only of `all`. Its caller waits for this. */
  after?(sql: string, rows: unknown[]): Promise<void> | void;
}

/** The same engine, with every query observed once, whichever way it goes: in
 * the slot or past it. */
export function watchQueries(engine: Engine, watcher: QueryWatcher): Engine {
  const { exclusive, read } = engine;
  const before = (sql: string) => watcher.before?.(sql);
  const reads = (q: Reads): Reads => ({
    async all(sql, values) {
      before(sql);
      const rows = await q.all(sql, values);
      await watcher.after?.(sql, rows);
      return rows as never;
    },
    rawAll: (sql) => (before(sql), q.rawAll(sql)),
  });
  const queries = (q: Queries): Queries => ({
    ...q,
    ...reads(q),
    async run(sql) {
      before(sql);
      await q.run(sql);
    },
    prepare: (sql) => (before(sql), q.prepare(sql)),
  });
  // A read may take the slot after all.
  const reading = new AsyncLocalStorage<boolean>();
  return {
    ...engine,
    exclusive(fn) {
      const isRead = reading.getStore() === true;
      return exclusive((q) => fn(isRead ? q : queries(q)));
    },
    read: (fn) => reading.run(true, () => read((q) => fn(reads(q)))),
  };
}

/** For an engine which a store has already. */
export function watchOpenEngine(engine: Engine, watcher: QueryWatcher): void {
  Object.assign(engine, watchQueries({ ...engine }, watcher));
}
