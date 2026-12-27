// Many rows with one statement each: a set is written as one JSON literal.
// The statements run in the caller's slot and transaction.
import { esc, type Queries } from './engine.ts';

export type RowValue = string | number | boolean | readonly string[] | null;
/** Values by column. The rows of one set all have the same columns. */
export type Row = Record<string, RowValue | undefined>;

const quoted = (name: string) => `"${name}"`;
const names = (columns: string[], of?: string) =>
  columns.map((name) => of ? `${of}.${quoted(name)}` : quoted(name)).join(', ');

/** Values travel as text, so the database converts them by the column's type
 * and a number keeps every digit. */
function transported(value: RowValue | undefined): string | string[] | null {
  if (value == null) return null;
  if (typeof value === 'string') return value.toWellFormed();
  return typeof value === 'object'
    ? value.map((item) => item.toWellFormed())
    : String(value);
}

/** JSON has no raw control characters, so any text is safe inside a literal. */
const literal = (value: unknown) => `${esc(JSON.stringify(value))}::JSON`;

/** A set of ids, for `id IN (${idSet(ids)})`. */
export const idSet = (ids: readonly string[]) =>
  `SELECT unnest(from_json_strict(${literal(ids)}, '["VARCHAR"]'))`;

export async function rowSets(q: Queries, tables: string[]) {
  const types = new Map<string, Map<string, string>>();
  const defaults = new Map<string, Map<string, string>>();
  for (
    const row of await q.all<
      { table: string; name: string; type: string; value: string | null }
    >(`SELECT table_name AS "table", column_name AS name, data_type AS type,
        column_default AS value FROM duckdb_columns()
      WHERE database_name = current_database() AND NOT internal
        AND table_name IN (${tables.map(esc).join(', ')})
      ORDER BY column_index`)
  ) {
    for (const map of [types, defaults]) {
      if (!map.has(row.table)) map.set(row.table, new Map());
    }
    types.get(row.table)!.set(row.name, row.type);
    if (row.value !== null) defaults.get(row.table)!.set(row.name, row.value);
  }

  /** The rows as a SELECT over one literal, in their order. */
  function selected(table: string, rows: readonly Row[]) {
    const columns = Object.keys(rows[0]);
    const known = types.get(table)!;
    const list = (name: string) => known.get(name)!.endsWith('[]');
    const shape = Object.fromEntries(
      columns.map((name) => [name, [list(name) ? ['VARCHAR'] : 'VARCHAR']]),
    );
    const sets = Object.fromEntries(
      columns.map((name) => [name, rows.map((row) => transported(row[name]))]),
    );
    return {
      columns,
      sql: `SELECT ${
        columns.map((name) =>
          `unnest(sets.${quoted(name)})::${known.get(name)} AS ${quoted(name)}`
        ).join(', ')
      } FROM (SELECT from_json_strict(${literal(sets)}, ${
        esc(JSON.stringify(shape))
      }) AS sets)`,
    };
  }

  /** An empty temporary table for rows of `table`. A second row with the same
   * id is refused, as it would be in the table itself. */
  async function stage(name: string, table: string, columns?: string[]) {
    await q.run(
      `CREATE OR REPLACE TEMP TABLE ${name} AS
      SELECT ${columns ? names(columns) : '*'} FROM ${table} LIMIT 0`,
    );
    for (const [column, value] of defaults.get(table)!) {
      if (columns && !columns.includes(column)) continue;
      await q.run(
        `ALTER TABLE ${name} ALTER ${quoted(column)} SET DEFAULT ${value}`,
      );
    }
    await q.run(`CREATE UNIQUE INDEX ${name}_id ON ${name} (id)`);
  }

  async function fill(name: string, table: string, rows: readonly Row[]) {
    if (!rows.length) return;
    const { columns, sql } = selected(table, rows);
    await q.run(`INSERT INTO ${name} (${names(columns)}) ${sql}`);
  }

  /** Append rows. `computed` are columns whose value is SQL. */
  async function append(
    table: string,
    rows: readonly Row[],
    computed: Record<string, string> = {},
  ) {
    if (!rows.length) return;
    const { columns, sql } = selected(table, rows);
    await q.run(
      `INSERT INTO ${table} (${names([...Object.keys(computed), ...columns])})
      SELECT ${[...Object.values(computed), 'added.*'].join(', ')}
      FROM (${sql}) added`,
    );
  }

  /** Copy the staged columns of rows which differ. Others keep their values. */
  async function update(name: string, table: string, columns: string[]) {
    await q.run(
      `UPDATE ${table} SET ${
        columns.map((column) => `${quoted(column)} = staged.${quoted(column)}`)
          .join(', ')
      } FROM ${name} staged WHERE ${table}.id = staged.id
      AND row(${names(columns, table)})
        IS DISTINCT FROM row(${names(columns, 'staged')})`,
    );
  }

  /** Make rows equal to the given ones by id, writing only what differs.
   * Columns which are not given keep their value. */
  async function upsert(table: string, rows: readonly Row[]) {
    for (
      const [index, set] of [
        ...Map.groupBy(rows, (row) => Object.keys(row).join()).values(),
      ].entries()
    ) {
      const name = `upsert_${table}_${index}`;
      const columns = Object.keys(set[0]);
      await stage(name, table, columns);
      await fill(name, table, set);
      await update(name, table, columns.filter((column) => column !== 'id'));
      await q.run(`INSERT INTO ${table} (${names(columns)})
        SELECT ${names(columns)} FROM ${name}
        WHERE id NOT IN (SELECT id FROM ${table})`);
      await q.run(`DROP TABLE ${name}`);
    }
  }

  return { stage, fill, append, update, upsert };
}
