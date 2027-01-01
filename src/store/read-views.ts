// Read transactions which are already open. While a COMMIT waits for the disk
// DuckDB lets no transaction begin or end, but one that is open can read on.
// This module knows connections. When to renew, and who reads here, is the
// engine's business.
export type Ask<Values, Rows> = (sql: string, values?: Values) => Promise<Rows>;

/** One connection, as far as views need it. */
export interface ViewConnection<Values, Rows> {
  run(sql: string): Promise<unknown>;
  runAndReadAll: Ask<Values, Rows>;
  closeSync(): void;
}

export interface ReadViews<Values, Rows> {
  /** Whether new readers find a view. */
  open(): boolean;
  /** Replaces the view by one of what is committed now. Only while no COMMIT
   * is running. Never fails and never waits for a reader: without a free
   * connection there is no view until a later renewal. */
  renew(): Promise<void>;
  /** Undefined if no view could answer. Then `fn` may have run in vain. */
  read<T>(
    fn: (ask: Ask<Values, Rows>) => Promise<T>,
  ): Promise<{ value: T } | undefined>;
  /** Waits for transactions which are ending, not for readers. Tells whether
   * no replaced view is left. */
  settled(): Promise<boolean>;
  /** Waits until nobody is left in a replaced view. Nobody can enter one, and
   * others go on in the current view. Without one, the first connection which
   * gets free opens it. Like `renew`, only while no COMMIT is running. */
  emptied(): Promise<void>;
  /** Once every `read` has returned. */
  close(): Promise<void>;
}

interface View<Connection> {
  connection: Connection;
  readers: number;
  /** One query at a time: the connection would only block a thread for each. */
  asked: Promise<unknown>;
}

/** The view, one with slow readers, and a spare. */
const MOST_CONNECTIONS = 3;

export function createReadViews<Values, Rows>(
  connect: () => Promise<ViewConnection<Values, Rows>>,
  onFailure: (error: unknown) => void,
): ReadViews<Values, Rows> {
  type Connection = ViewConnection<Values, Rows>;
  const connections = new Set<Connection>();
  /** Without a transaction. */
  const free: Connection[] = [];
  /** Not for new readers any more, but somebody is still inside. */
  const replaced = new Set<View<Connection>>();
  const ending = new Set<Promise<void>>();
  /** Those of them whose last query is through. */
  const rollingBack = new Set<Promise<void>>();
  let current: View<Connection> | undefined;
  let renewing: Promise<void> | undefined;
  /** Hears of each replaced view which has ended after its last reader. */
  let onEmptied: (() => void) | undefined;
  let failing = false;

  /** Once, until a view opens again. */
  function failed(error: unknown): void {
    if (!failing) onFailure(error);
    failing = true;
  }

  function discard(connection: Connection): void {
    connections.delete(connection);
    try {
      connection.closeSync();
    } catch (error) {
      failed(error);
    }
  }

  async function rollBack(connection: Connection): Promise<void> {
    try {
      await connection.run('ROLLBACK');
      free.push(connection);
    } catch (error) {
      failed(error);
      discard(connection);
    }
  }

  function end(view: View<Connection>): Promise<void> {
    replaced.delete(view);
    const ended = view.asked.then(() => {
      const done = rollBack(view.connection)
        .finally(() => rollingBack.delete(done));
      rollingBack.add(done);
      return done;
    }).finally(() => ending.delete(ended));
    ending.add(ended);
    return ended;
  }

  /** No new readers. The last one inside ends it, or nobody is. */
  function retire(view: View<Connection>): Promise<void> | undefined {
    if (current !== view) return;
    current = undefined;
    if (view.readers === 0) return end(view);
    replaced.add(view);
  }

  async function freeConnection(): Promise<Connection | undefined> {
    const connection = free.pop();
    if (connection) return connection;
    if (connections.size >= MOST_CONNECTIONS) {
      // No COMMIT runs now, so this takes no longer than a renewal. A reader
      // who is still inside is not waited for.
      await Promise.all(rollingBack);
      return free.pop();
    }
    const opened = await connect();
    connections.add(opened);
    return opened;
  }

  async function begin(): Promise<View<Connection> | undefined> {
    let connection: Connection | undefined;
    try {
      connection = await freeConnection();
      if (!connection) return;
      await connection.run('BEGIN TRANSACTION READ ONLY');
      // BEGIN alone is lazy: the first statement fixes what the view sees.
      await connection.runAndReadAll('SELECT txid_current()');
      failing = false;
      return { connection, readers: 0, asked: Promise.resolve() };
    } catch (error) {
      failed(error);
      if (connection) discard(connection);
    }
  }

  async function replace(): Promise<void> {
    if (current) await retire(current);
    current = await begin();
  }

  function renew(): Promise<void> {
    const done = replace().finally(() => renewing = undefined);
    return renewing = done;
  }

  async function read<T>(
    fn: (ask: Ask<Values, Rows>) => Promise<T>,
  ): Promise<{ value: T } | undefined> {
    while (!current && renewing) await renewing;
    const view = current;
    if (!view) return;
    let broken = false;
    const ask: Ask<Values, Rows> = (sql, values) => {
      const answer = view.asked.then(() =>
        view.connection.runAndReadAll(sql, values)
      );
      view.asked = answer.catch((error) => {
        broken = true;
        failed(error);
        void retire(view);
      });
      return answer;
    };
    view.readers++;
    try {
      const value = await fn(ask);
      return broken ? undefined : { value };
    } catch (error) {
      if (!broken) throw error;
    } finally {
      view.readers--;
      // Nobody waits for this end: it needs the same lock as a COMMIT.
      if (view.readers === 0 && replaced.has(view)) {
        void end(view).then(() => onEmptied?.());
      }
    }
  }

  async function settled(): Promise<boolean> {
    await Promise.all(ending);
    return replaced.size === 0;
  }

  async function emptied(): Promise<void> {
    // Whoever wants to read while there is no view waits for the next one.
    const opened = Promise.withResolvers<void>();
    if (!current) renewing = opened.promise;
    while (replaced.size) {
      const { promise, resolve } = Promise.withResolvers<void>();
      onEmptied = resolve;
      if (!current) {
        await replace();
        if (current) opened.resolve();
      }
      if (replaced.size) await promise;
    }
    // The last ones may have left together, with no room for a view before.
    if (!current) await replace();
    onEmptied = renewing = undefined;
    opened.resolve();
  }

  async function close(): Promise<void> {
    if (current) void retire(current);
    await settled();
    for (const connection of [...connections]) discard(connection);
  }

  return {
    open: () => current !== undefined,
    renew,
    read,
    settled,
    emptied,
    close,
  };
}
