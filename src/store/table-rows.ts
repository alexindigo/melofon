import type { Engine, Queries } from './engine.ts';

/** Committed rows owned by one table port; callers never receive live objects. */
export function createTableRows<Row>(key: (row: Row) => string) {
  let rows = new Map<string, Row>();
  function load(values: readonly Row[]): void {
    rows = new Map(values.map((row) => [key(row), structuredClone(row)]));
  }
  function get(id: string): Row | undefined {
    return structuredClone(rows.get(id));
  }
  function all(): Row[] {
    return structuredClone([...rows.values()]);
  }
  function put(row: Row): void {
    rows.set(key(row), structuredClone(row));
  }
  function remove(id: string): void {
    rows.delete(id);
  }
  return { load, get, all, put, remove };
}

type LoadRows = (q: Queries) => Promise<() => void>;
const publications = new WeakMap<Queries, (() => void)[]>();

/** Cross-table mutations publish synchronously in one slot announcement. */
export function publishTableRows(q: Queries, publish: () => void): void {
  let batch = publications.get(q);
  if (!batch) {
    batch = [];
    publications.set(q, batch);
    q.afterCommit(function publishCommittedTables() {
      for (const update of batch!) update();
    });
  }
  batch.push(publish);
}
const tables = new WeakMap<
  Engine,
  { load: LoadRows; ready: Promise<void> }[]
>();
const closed = new WeakSet<Engine>();

export function closeTableRows(engine: Engine): void {
  closed.add(engine);
}

export function requireTableRows(engine: Engine): void {
  if (closed.has(engine) || !engine.health().ok) {
    throw new Error('Store is closed');
  }
}

/** Store construction starts hydration before a port can be consumed. */
export function registerTableRows(
  engine: Engine,
  load: LoadRows,
): Promise<void> {
  const ready = engine.exclusive(async function hydrateRows(q) {
    q.afterCommit(await load(q));
  });
  // openStore and the port's reads both observe a failed load.
  void ready.catch(() => {});
  const registered = tables.get(engine) ?? [];
  registered.push({ load, ready });
  tables.set(engine, registered);
  return ready;
}

export async function tableRowsReady(engine: Engine): Promise<void> {
  await Promise.all((tables.get(engine) ?? []).map((table) => table.ready));
}

/** Test-only SQL captures all tables in its slot, then publishes them together. */
export async function reloadTableRows(
  engine: Engine,
  q: Queries,
): Promise<void> {
  const publish: (() => void)[] = [];
  for (const table of tables.get(engine) ?? []) {
    publish.push(await table.load(q));
  }
  q.afterCommit(function publishReloadedRows() {
    for (const update of publish) update();
  });
}
