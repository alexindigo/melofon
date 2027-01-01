// A killed server always starts again. A kill keeps what reached the database
// file and its write-ahead log, so copies of both stand for a kill.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from '@std/assert';
import { openDatabase } from '../src/store/engine.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { scopedLog } from '../src/logging.ts';
import {
  type Contents,
  contents,
  copyDatabase,
  type Kill,
  killAfterEveryStatement,
  releasedDatabase,
} from './helpers/kills.ts';
import { captureLogs } from './helpers/logging.ts';

const releases = ['v0.3.0', 'v0.4.0', 'v0.5.4', 'v0.5.5'];

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: 'store-kill-' });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function start(dir: string): Promise<void> {
  const store = await openStore(dir);
  await store.close();
}

/** Contents without what legitimately differs between two installs. */
function comparable(all: Contents): Contents {
  for (const row of all.migrations) delete row.applied_at;
  for (const row of all.catalog_revision) delete row.epoch;
  return all;
}

/** Name the statement after which a kill would lock the household out. */
async function afterEach(kills: Kill[], check: (dir: string) => Promise<void>) {
  assert(kills.length > 0);
  for (const { dir, statement } of kills) {
    try {
      await check(dir);
    } catch (cause) {
      throw new Error(`Cannot start after a kill following: ${statement}`, {
        cause,
      });
    }
  }
}

async function replay(dir: string): Promise<void> {
  const { instance, conn } = await openDatabase(dir, scopedLog('db'));
  conn.closeSync();
  instance.closeSync();
}

/** Start again, and end with what an undisturbed start has. */
function startsWith(expected: Contents) {
  return async (dir: string) => {
    await start(dir);
    assertEquals(comparable(await contents(dir)), expected);
  };
}

/** Every old row is still there, in the columns which the upgrade kept. */
function assertKept(old: Contents, upgraded: Contents) {
  for (const [table, rows] of Object.entries(old)) {
    if (!rows.length) continue;
    const columns = Object.keys(rows[0]).filter((name) =>
      name in upgraded[table][0]
    );
    const values = (row: Contents[string][number]) =>
      JSON.stringify(columns.map((name) => row[name]));
    const now = new Set(upgraded[table].map(values));
    for (const row of rows) {
      assert(now.has(values(row)), `${table} lost ${values(row)}`);
    }
  }
}

function child(dir: string, ...moment: string[]): Deno.Command {
  return new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=manual',
      '--no-check',
      '--allow-all',
      'tests/fixtures/store-kill.ts',
      dir,
      ...moment,
    ],
    stdin: 'piped',
    stdout: 'piped',
    stderr: 'piped',
  });
}

async function killed(dir: string, ...moment: string[]): Promise<void> {
  const process = child(dir, ...moment).spawn();
  await process.stdin.close();
  const { signal, stderr } = await process.output();
  assertEquals(signal, 'SIGKILL', new TextDecoder().decode(stderr));
}

async function playerNames(dir: string): Promise<string[]> {
  const store = await openStore(dir);
  try {
    return (await store.players.list()).map((player) => player.name);
  } finally {
    await store.close();
  }
}

/** It starts with these players, and leaves no other file behind. */
async function assertOnlyDatabase(dir: string, players: string[]) {
  assertEquals(await playerNames(dir), players);
  assertEquals(
    [...Deno.readDirSync(dir)].map((entry) => entry.name),
    ['melofon.duckdb'],
  );
}

// A new schema or migration statement which DuckDB cannot replay fails here.
Deno.test('a kill after any statement of a first start leaves a database that starts', async () => {
  await withDir(async (root) => {
    const kills = await killAfterEveryStatement(
      `${root}/data`,
      `${root}/kills`,
      () => start(`${root}/data`),
    );
    // Replaying is what fails. A full start repeats the same idempotent
    // schema each time, so a few of them cover finishing the first start.
    const step = Math.ceil(kills.length / 4);
    const [full, replayed] = [
      kills.filter((_, i) => i % step === 0),
      kills.filter((_, i) => i % step !== 0),
    ];
    await afterEach(replayed, replay);
    await afterEach(
      full,
      startsWith(comparable(await contents(`${root}/data`))),
    );
  });
});

// Rows matter: DuckDB cannot replay a transaction which writes to a table and
// then renames it, and only a table with rows shows that.
for (const release of releases) {
  Deno.test(`a kill after any statement of an upgrade from ${release} keeps every row`, async () => {
    await withDir(async (root) => {
      const dir = `${root}/data`;
      await releasedDatabase(release, dir);
      const old = await contents(dir);
      const kills = await killAfterEveryStatement(
        dir,
        `${root}/kills`,
        () => start(dir),
      );
      const upgraded = comparable(await contents(dir));
      await afterEach(kills, startsWith(upgraded));
      assertKept(old, upgraded);
    });
  });
}

// Files which v0.5.5 left behind and can never open again itself.
for (
  const [locked, rows] of [
    ['v0.5.5-killed', 'v0.5.5'],
    ['v0.5.4-to-v0.5.5-killed', 'v0.5.4'],
  ]
) {
  Deno.test(`a database locked out by v0.5.5 opens again with nothing lost: ${locked}`, async () => {
    await withDir(async (root) => {
      const dir = `${root}/data`;
      await releasedDatabase(rows, `${root}/rows`);
      await releasedDatabase(locked, dir);
      await assertRejects(() => contents(dir), Error, 'GetDefaultDatabase');
      // Kitchen is the last write before the kill.
      assert((await playerNames(dir)).includes('Kitchen'));
      assertKept(
        comparable(await contents(`${root}/rows`)),
        comparable(await contents(dir)),
      );
    });
  });
}

Deno.test('a data directory may have quotes, spaces and other letters in its name', async () => {
  await withDir(async (root) => {
    const dir = `${root}/Zo\u00eb's "music" \u97f3\u697d; data`;
    await killed(dir, 'write');
    assertEquals(await playerNames(dir), ['Home', 'Kitchen']);
    assertEquals(
      [...Deno.readDirSync(dir)].map((entry) => entry.name),
      ['melofon.duckdb'],
    );
  });
});

Deno.test('an interrupted first start leaves nothing which stops the next one', async () => {
  // Sizes which a kill can leave, also in v0.5.5: none is a whole database.
  for (const size of [0, 4096, 12287]) {
    await withDir(async (dir) => {
      await Deno.writeFile(`${dir}/melofon.duckdb`, new Uint8Array(size));
      await Deno.writeFile(`${dir}/melofon.duckdb.new`, new Uint8Array(4096));
      await assertOnlyDatabase(dir, ['Home']);
    });
  }
});

Deno.test('a first start needs neither hard links nor a rename', async () => {
  await withDir(async (dir) => {
    const { link, rename } = Deno;
    Deno.link = Deno.rename = () =>
      Promise.reject(new Deno.errors.PermissionDenied());
    try {
      await assertOnlyDatabase(dir, ['Home']);
    } finally {
      Object.assign(Deno, { link, rename });
    }
  });
});

/** A first start in its own process, held at one point until `go`. */
async function pausedStart(dir: string, at: string, name: string) {
  const process = child(dir, 'pause', at, name).spawn();
  const reader = process.stdout.getReader();
  assertEquals(new TextDecoder().decode((await reader.read()).value), 'paused');
  reader.releaseLock();
  return {
    async go(): Promise<{ saved: boolean; error: string }> {
      await process.stdin.close();
      const { success, stderr } = await process.output();
      return { saved: success, error: new TextDecoder().decode(stderr) };
    },
  };
}

for (const at of ['create', 'USE']) {
  Deno.test(`a first start held at ${at} keeps what another start saved meanwhile`, async () => {
    await withDir(async (dir) => {
      const held = await pausedStart(dir, at, 'Held');
      const other = await pausedStart(dir, 'create', 'Other');
      // At USE the held start already owns the database.
      const refused = at === 'USE';
      const { saved, error } = await other.go();
      assertEquals(saved, !refused, error);
      if (refused) assertStringIncludes(error, 'Could not set lock');
      const result = await held.go();
      assert(result.saved, result.error);
      await assertOnlyDatabase(
        dir,
        refused ? ['Home', 'Held'] : ['Home', 'Other', 'Held'],
      );
    });
  });
}

for (const first of ['Held', 'Other']) {
  Deno.test(`two first starts while one creates the database lose nothing: ${first} goes first`, async () => {
    await withDir(async (dir) => {
      const held = await pausedStart(dir, 'DETACH', 'Held');
      const other = await pausedStart(dir, 'create', 'Other');
      const starts = first === 'Held'
        ? [held.go(), other.go()]
        : [other.go(), held.go()].reverse();
      const results = await Promise.all(starts);
      const saved = ['Held', 'Other'].filter((_, i) => results[i].saved);
      assert(saved.length > 0, results.map((r) => r.error).join('\n'));
      for (const result of results) {
        if (!result.saved) {
          assertStringIncludes(result.error, 'Could not set lock');
        }
      }
      const names = await playerNames(dir);
      assertEquals(names.sort(), ['Home', ...saved].sort());
    });
  });
}

Deno.test('a database in use by another process is refused and left unchanged', async () => {
  await withDir(async (dir) => {
    await using owner = child(dir, 'hold').spawn();
    const reader = owner.stdout.getReader();
    assertEquals(new TextDecoder().decode((await reader.read()).value), 'open');
    const files = () =>
      Promise.all(
        ['', '.wal'].map((suffix) =>
          Deno.readFile(`${dir}/melofon.duckdb${suffix}`)
        ),
      );
    const before = await files();
    const { records, log } = captureLogs();
    await assertRejects(() => openStore(dir, { log }), Error, 'lock');
    assertEquals(
      records().filter((r) => r.event === 'database_unreadable'),
      [],
    );
    assertEquals(await files(), before);
    owner.kill('SIGKILL');
    await owner.status;
    await reader.cancel();
    assertEquals(await playerNames(dir), ['Home', 'Kitchen']);
  });
});

for (const from of ['a new install', 'v0.5.4']) {
  Deno.test(`SIGKILL right after the first write on ${from} keeps that write`, async () => {
    await withDir(async (dir) => {
      if (from !== 'a new install') await releasedDatabase(from, dir);
      await killed(dir, 'write');
      assert((await playerNames(dir)).includes('Kitchen'));
    });
  });
}

Deno.test('SIGKILL while a first start runs does not stop the next start', async () => {
  for (
    const statement of [
      'ATTACH',
      'DETACH',
      'ALTER TABLE lookup_jobs',
      'CHECKPOINT',
    ]
  ) {
    await withDir(async (dir) => {
      await killed(dir, 'during', statement);
      assertEquals(await playerNames(dir), ['Home'], statement);
      assertEquals(
        [...Deno.readDirSync(dir)].map((entry) => entry.name),
        ['melofon.duckdb'],
      );
    });
  }
});

Deno.test('SIGKILL while an upgrade runs lets the next start finish it', async () => {
  await withDir(async (root) => {
    await releasedDatabase('v0.3.0', `${root}/undisturbed`);
    await start(`${root}/undisturbed`);
    const upgraded = comparable(await contents(`${root}/undisturbed`));
    for (
      const statement of [
        'CREATE OR REPLACE VIEW',
        'ALTER TABLE lookup_jobs',
        'CHECKPOINT',
      ]
    ) {
      const dir = `${root}/${statement}`;
      await releasedDatabase('v0.3.0', dir);
      await killed(dir, 'during', statement);
      await startsWith(upgraded)(dir);
    }
  });
});

Deno.test('numbered rows stay unique and in order after an upgrade and a kill', async () => {
  // Every table numbered by a sequence, and how to add one more row to it.
  const tables = {
    star_events: ['seq', '*'],
    file_events: ['seq', '*'],
    album_events: ['seq', '*'],
    candidates: ['seq', '* REPLACE (uuid()::VARCHAR AS id)'],
    lookup_jobs: ['seq', '* REPLACE (uuid()::VARCHAR AS id)'],
    client_players: ['player_id', '* REPLACE (uuid()::VARCHAR AS client)'],
    // These came after that release, so their first rows are new ones.
    lookup_looks: ['seq', '*'],
    artwork_looks: ['seq', '*'],
    relocations: ['seq', '*'],
  };
  await withDir(async (root) => {
    const dir = `${root}/data`, copy = `${root}/kill`;
    await releasedDatabase('v0.5.4', dir);
    const old = await contents(dir);
    const addRows = async (store: Awaited<ReturnType<typeof openStore>>) => {
      for (const [table, [number, columns]] of Object.entries(tables)) {
        if (table === 'artwork_looks') {
          await rawSql(store).run(
            `INSERT INTO artwork_looks (kind, id) VALUES ('song', 'song')`,
          );
          continue;
        }
        if (table === 'lookup_looks') {
          await rawSql(store).run(`INSERT INTO lookup_looks
            (entity_type, entity_id, plugin, scanned)
            VALUES ('song', 'song', '', true)`);
          continue;
        }
        if (table === 'relocations') {
          await rawSql(store).run(`INSERT INTO relocations (id, album_id,
              library_id, wanted, target, state, folders, other_access,
              changed_at)
            VALUES (uuid()::VARCHAR, 'album', 'library', 'new', 'new',
              'waiting', '{}', false, now())`);
          continue;
        }
        await rawSql(store).run(
          `INSERT INTO ${table} BY NAME SELECT ${
            columns.replace('*', `* EXCLUDE (${number})`)
          } FROM ${table} LIMIT 1`,
        );
      }
    };
    const before = await openStore(dir);
    try {
      const numbered = await rawSql(before).all<{ name: string }>(
        `SELECT DISTINCT table_name AS name FROM duckdb_columns()
          WHERE column_default LIKE '%nextval%' ORDER BY name`,
      );
      assertEquals(
        numbered.map((row) => row.name),
        Object.keys(tables).sort(),
      );
      await addRows(before);
      await copyDatabase(dir, copy);
    } finally {
      await before.close();
    }
    const first = await contents(dir);
    const after = await openStore(copy);
    try {
      await addRows(after);
    } finally {
      await after.close();
    }
    const now = await contents(copy);
    for (const [table, [number]] of Object.entries(tables)) {
      const numbers = (all: Contents) =>
        all[table].map((row) => Number(row[number])).sort((a, b) => a - b);
      const kept = old[table] ? numbers(old) : [];
      assertEquals(numbers(first).slice(0, kept.length), kept);
      assert(numbers(first).length > kept.length, table);
      assertEquals(numbers(now).slice(0, -1), numbers(first), table);
      const [last, added] = numbers(now).slice(-2);
      assert(added > last, `${table}: ${added} after ${last}`);
    }
  });
});

Deno.test('a WAL that cannot be read stops the server and leaves both files unchanged', async () => {
  await withDir(async (dir) => {
    await releasedDatabase('v0.5.5-killed', dir);
    const database = `${dir}/melofon.duckdb`, wal = `${database}.wal`;
    const damaged = await Deno.readFile(wal);
    damaged[damaged.length >> 1] ^= 0xff;
    await Deno.writeFile(wal, damaged);
    const before = await Deno.readFile(database);
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: [
        'run',
        '--frozen',
        '--cached-only',
        '--node-modules-dir=manual',
        '--no-check',
        '--allow-all',
        'main.ts',
      ],
      env: {
        MELOFON_DATA: dir,
        MELOFON_SECRET: 'unreadable-wal',
        MELOFON_AIRPLAY_MDNS: 'off',
      },
      stdout: 'piped',
      stderr: 'piped',
    }).output();
    const text = new TextDecoder();
    const output = text.decode(stdout) + text.decode(stderr);
    assertEquals(code, 1, output);
    const event = output.split('\n').find((line) =>
      line.includes('event=database_unreadable ')
    );
    assert(event, output);
    assertStringIncludes(event, `database="${database}"`);
    assertStringIncludes(event, `wal="${wal}"`);
    assertEquals(await Deno.readFile(database), before);
    assertEquals(await Deno.readFile(wal), damaged);
    assertEquals([...Deno.readDirSync(dir)].length, 2);
  });
});
