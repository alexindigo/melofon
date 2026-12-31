import { assert, assertEquals, assertRejects } from '@std/assert';
import { DuckDBConnection } from '@duckdb/node-api';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { tagged } from './helpers/tagged.ts';

const SONGS = 2500;

/** A catalog with many songs, of which only the first has a file. `onQuery`
 * hears of each query once DuckDB is through with it, before its rows are
 * converted. */
async function manySongs(
  work: (
    store: Store,
    onQuery: (listener: (sql: string) => void) => void,
  ) => Promise<void>,
) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'scan-start-' }),
  );
  let through: ((sql: string) => void) | undefined;
  const { runAndReadAll } = DuckDBConnection.prototype;
  // The engine takes this method when it opens a connection.
  DuckDBConnection.prototype.runAndReadAll = async function (...args) {
    const reader = await runAndReadAll.apply(this, args);
    through?.(args[0]);
    return reader;
  };
  let store: Store | undefined;
  try {
    store = await openStore(`${dir}/data`);
    await Deno.mkdir(`${dir}/music`);
    await tagged(`${dir}/music/0.mp3`, {
      TIT2: 'Song',
      TPE1: 'Artist',
      TALB: 'Album',
    });
    await createLibraries(store).add('Music', `${dir}/music`);
    await scanLibrary(store);
    const sql = rawSql(store);
    for (
      const [table, path] of [['files', 'path'], ['file_identity', 'rel_path']]
    ) {
      await sql.run(`INSERT INTO ${table} SELECT * EXCLUDE (n) REPLACE (
        id || '-' || n AS id, replace(${path}, '0.mp3', n || '.mp3') AS ${path})
        FROM ${table}, range(1, ${SONGS}) others(n)`);
    }
    await work(store, (listener) => through = listener);
  } finally {
    through = undefined;
    await store?.close();
    DuckDBConnection.prototype.runAndReadAll = runAndReadAll;
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test('the songs which a scan starts with are read in turns', () =>
  manySongs(async (store, onQuery) => {
    for (const read of ['scanFilesSnapshot', 'identitySnapshot'] as const) {
      let others: ReturnType<typeof setInterval> | undefined;
      let turns = 0;
      onQuery(() => others ??= setInterval(() => turns++, 0));
      const rows = await store.catalog[read]();
      clearInterval(others);
      assert(others);
      assertEquals(new Set(rows.map(({ id }) => id)).size, SONGS);
      assert(turns >= 2, `${read}: others had ${turns} turns`);
    }
  }));

Deno.test('a scan starts with one state of the catalog, whatever is written meanwhile', () =>
  manySongs(async (store, onQuery) => {
    const { catalog } = store;
    const { scanFilesSnapshot, identitySnapshot } = catalog;
    const moved = (paths: string[]) =>
      paths.filter((path) => path.startsWith('moved/')).length;
    const seen: Record<string, number> = {};
    // The start ends once both are there.
    const both = new AbortController();
    const see = (name: string, paths: string[]) => {
      seen[name] = moved(paths);
      if (Object.keys(seen).length === 2) both.abort(new Error('started'));
    };
    catalog.scanFilesSnapshot = async () => {
      const files = await scanFilesSnapshot();
      see('files', files.map(({ rel }) => rel));
      return files;
    };
    catalog.identitySnapshot = async () => {
      const rows = await identitySnapshot();
      see('identities', rows.map((row) => row.rel_path));
      return rows;
    };
    // Somebody moves all songs as soon as DuckDB is through with the first query.
    const queried = Promise.withResolvers<void>();
    const move = queried.promise.then(() =>
      engineForTesting(store).exclusive((q) =>
        q.run(`UPDATE file_identity SET rel_path = 'moved/' || rel_path`)
      )
    );
    onQuery((sql) => {
      if (sql.includes('AS scan_facts')) queried.resolve();
    });
    await assertRejects(
      () =>
        scanLibrary(store, undefined, undefined, undefined, {
          mode: 'quick',
          signal: both.signal,
        }),
      Error,
      'started',
    );
    await move;
    assertEquals(
      moved((await identitySnapshot()).map((row) => row.rel_path)),
      SONGS,
    );
    assertEquals(seen, { files: 0, identities: 0 });
  }));
