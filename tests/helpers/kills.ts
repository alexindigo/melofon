import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { gunzipSync } from 'node:zlib';

const FILE = 'melofon.duckdb';
const parts = [FILE, `${FILE}.wal`];

/** A data directory exactly as a kill after `statement` would leave it. */
export interface Kill {
  dir: string;
  statement: string;
}

/** Copying both files while they are in use is what a kill leaves on disk. */
export async function copyDatabase(from: string, to: string): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  for (const part of parts) {
    try {
      await Deno.copyFile(`${from}/${part}`, `${to}/${part}`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

async function filesOnDisk(dir: string): Promise<string> {
  const seen = [];
  for (const part of parts) {
    try {
      const { size, mtime } = await Deno.stat(`${dir}/${part}`);
      seen.push(`${part} ${size} ${mtime?.getTime()}`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return seen.join();
}

/** Copy the database and its WAL after every statement which changed them. */
export async function killAfterEveryStatement(
  dir: string,
  copies: string,
  run: () => Promise<void>,
): Promise<Kill[]> {
  const kills: Kill[] = [];
  const original = DuckDBConnection.prototype.run;
  let before = await filesOnDisk(dir);
  DuckDBConnection.prototype.run = async function (sql, ...rest) {
    const result = await original.call(this, sql, ...rest);
    const after = await filesOnDisk(dir);
    if (after !== before) {
      before = after;
      const copy = `${copies}/${kills.length}`;
      await copyDatabase(dir, copy);
      kills.push({ dir: copy, statement: sql.trim() });
    }
    return result;
  };
  try {
    await run();
  } finally {
    DuckDBConnection.prototype.run = original;
  }
  return kills;
}

/** Unpack a database which a released version made (fixtures/releases). */
export async function releasedDatabase(
  name: string,
  dir: string,
): Promise<void> {
  await Deno.mkdir(dir, { recursive: true });
  for (const part of parts) {
    const packed = new URL(
      `../fixtures/releases/${part.replace('melofon', name)}.gz`,
      import.meta.url,
    );
    try {
      await Deno.writeFile(
        `${dir}/${part}`,
        gunzipSync(await Deno.readFile(packed)),
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

export type Contents = Record<string, Record<string, string | null>[]>;

/** Every row of every table, read without Melofon or any upgrade. */
export async function contents(dir: string): Promise<Contents> {
  const instance = await DuckDBInstance.create(`${dir}/${FILE}`);
  const conn = await instance.connect();
  const read = async (sql: string) =>
    (await conn.runAndReadAll(sql)).getRowObjectsJson() as Contents[string];
  try {
    const all: Contents = {};
    for (
      const { name } of await read(
        'SELECT table_name AS name FROM duckdb_tables() ORDER BY table_name',
      )
    ) {
      all[name!] = await read(
        `SELECT COLUMNS(*)::VARCHAR FROM "${name}" ORDER BY ALL`,
      );
    }
    return all;
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
}
