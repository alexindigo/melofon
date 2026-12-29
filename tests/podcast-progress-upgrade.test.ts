import {
  assert,
  assertEquals,
  assertObjectMatch,
  assertRejects,
} from '@std/assert';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { createPersistence } from '../src/persistence.ts';
import { planRestore } from '../src/player.ts';
import { createQueueResolver } from '../src/queue-source.ts';
import { songQueue, stopped } from './helpers/queue.ts';
import { DuckDBConnection } from '@duckdb/node-api';
import {
  type Contents,
  contents,
  killAfterEveryStatement,
  releasedDatabase,
} from './helpers/kills.ts';

Deno.test('podcast owner persistence: queue and state save owner with position atomically', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'podcast-owner-store-' });
  let store = await openStore(dir);
  const queue = songQueue(['one', 'two']);
  const alice = {
    ...stopped,
    state: 'pause' as const,
    currentIndex: 0,
    positionMs: 600000,
    ownerUserId: "alice's-id",
  };
  try {
    await store.playback.saveQueue(1, queue, alice);
    const saved = await store.playback.loadPlayerState(1);
    assertObjectMatch(saved!, alice);
    // An invalid occurrence batch must roll back the owner and position too.
    const bob = { ...alice, ownerUserId: 'bob', positionMs: 1500000 };
    await assertRejects(() =>
      store.playback.saveQueue(1, {
        ...queue,
        items: [...queue.items, queue.items[0]],
      }, bob)
    );
    assertEquals(await store.playback.loadQueue(1), queue);
    assertEquals(await store.playback.loadPlayerState(1), saved);
    await store.close();
    store = await openStore(dir);
    assertEquals(await store.playback.loadPlayerState(1), saved);
    // NULL explicitly clears ownership, without changing the other facts.
    const unowned = { ...alice, ownerUserId: null };
    await store.playback.saveState(1, unowned);
    assertEquals(
      await rawSql(store).all(
        'SELECT owner_user_id, position_ms FROM player_state WHERE player_id = 1',
      ),
      [{ owner_user_id: null, position_ms: 600000n }],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('podcast owner persistence: adapter binds immutable owner to native cutoff position', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'podcast-owner-cutoff-' });
  const store = await openStore(dir);
  const persistence = createPersistence(store);
  const cutoff = Promise.withResolvers<number>();
  const snapshot = {
    ...stopped,
    state: 'play' as const,
    currentIndex: 0,
    positionMs: 5,
    ownerUserId: 'alice',
  };
  try {
    await store.playback.saveQueue(1, songQueue(['one']));
    persistence.saveState(snapshot, cutoff.promise);
    snapshot.ownerUserId = 'bob';
    snapshot.positionMs = 1500000;
    cutoff.resolve(600000);
    await persistence.drain();
    assertObjectMatch((await store.playback.loadPlayerState(1))!, {
      state: 'play',
      ownerUserId: 'alice',
      positionMs: 600000,
    });
  } finally {
    cutoff.resolve(600000);
    await persistence.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('podcast owner persistence: restore plan keeps owner and seekable episode position', async () => {
  const queue = {
    items: [{ id: 1, reference: { kind: 'episode', id: 'one' } as const }],
    nextId: 2,
    version: 1,
  };
  const resolve = createQueueResolver({
    getSong: () => Promise.resolve(null),
    getStation: () => Promise.resolve(null),
    getEpisode: () =>
      Promise.resolve({
        channelId: 'show',
        title: 'Episode',
        artistName: 'Show',
        durationMs: null,
      }),
  });
  for (const ownerUserId of ['alice', null]) {
    const saved = {
      ...stopped,
      state: 'play' as const,
      currentIndex: 0,
      positionMs: 600000,
      ownerUserId,
      updatedAtMs: 1000,
    };
    const snapshot = await planRestore({
      queue,
      saved,
      resolve,
      nowMs: 1000,
      maxAgeMs: 1000,
      selectedOutputPresent: true,
    });
    assert(snapshot);
    assertObjectMatch(snapshot, {
      state: 'play',
      positionMs: 600000,
      ownerUserId,
    });
  }
});

function comparableUpgrade(all: Contents): Contents {
  for (const row of all.migrations) delete row.applied_at;
  return all;
}

function assertReleaseRowsKept(old: Contents, upgraded: Contents) {
  for (const [table, rows] of Object.entries(old)) {
    if (!rows.length) continue;
    const columns = Object.keys(rows[0]);
    const values = (row: Contents[string][number]) =>
      JSON.stringify(columns.map((column) => row[column]));
    const current = new Set(upgraded[table].map(values));
    for (const row of rows) {
      assert(current.has(values(row)), `${table} lost ${values(row)}`);
    }
  }
}

Deno.test('podcast owner upgrade: genuine v0.5.7 rows survive plain ALTER and every interrupted statement', async () => {
  const fixture = new URL(
    './fixtures/releases/v0.5.7.duckdb.gz',
    import.meta.url,
  );
  assert(
    (await Deno.stat(fixture)).size > 0,
    'real release fixture is required',
  );
  const root = await Deno.makeTempDir({ prefix: 'podcast-owner-upgrade-' });
  const dir = `${root}/data`;
  const statements: string[] = [];
  const run = DuckDBConnection.prototype.run;
  try {
    await releasedDatabase('v0.5.7', dir);
    const old = await contents(dir);
    assert(old.users.length >= 2);
    assert(old.player_state.length >= 2);
    assert(old.server_queue.length >= 2);
    assert(!('owner_user_id' in old.player_state[0]));
    // Observe statements too: the WAL may only change at the migration COMMIT.
    DuckDBConnection.prototype.run = function (sql, ...rest) {
      statements.push(sql.trim());
      return run.call(this, sql, ...rest);
    };
    const kills = await killAfterEveryStatement(
      dir,
      `${root}/kills`,
      async () => {
        const store = await openStore(dir);
        await store.close();
      },
    );
    DuckDBConnection.prototype.run = run;
    assertEquals(
      statements.filter((sql) =>
        /^ALTER TABLE player_state ADD COLUMN (?:IF NOT EXISTS )?owner_user_id VARCHAR$/i
          .test(sql)
      ).length,
      1,
      'one ordinary nullable owner ALTER, not a table rebuild',
    );
    assertEquals(
      statements.filter((sql) =>
        /^(DROP TABLE player_state|ALTER TABLE player_state.*RENAME)/i.test(sql)
      ),
      [],
    );
    const upgraded = comparableUpgrade(await contents(dir));
    assertReleaseRowsKept(comparableUpgrade(old), upgraded);
    for (const row of upgraded.player_state) {
      assertEquals(row.owner_user_id, null);
    }
    assert(
      upgraded.migrations.some((row) =>
        row.id === 'players-progress-owner-001'
      ),
    );
    assert(kills.length > 0);
    for (const kill of kills) {
      try {
        const store = await openStore(kill.dir);
        await store.close();
        assertEquals(comparableUpgrade(await contents(kill.dir)), upgraded);
      } catch (cause) {
        throw new Error(`Upgrade replay after ${kill.statement}`, { cause });
      }
    }
  } finally {
    DuckDBConnection.prototype.run = run;
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('podcast owner upgrade: SIGKILL during the owner ALTER replays with old state intact', async () => {
  const root = await Deno.makeTempDir({ prefix: 'podcast-owner-kill-' });
  try {
    await releasedDatabase('v0.5.7', root);
    const old = await contents(root);
    assert(old.player_state.length >= 2, 'not an empty new database');
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        'run',
        '--frozen',
        '--cached-only',
        '--node-modules-dir=manual',
        '--no-check',
        '--allow-all',
        'tests/fixtures/store-kill.ts',
        root,
        'during',
        'ALTER TABLE player_state ADD COLUMN IF NOT EXISTS owner_user_id',
      ],
      stdout: 'piped',
      stderr: 'piped',
    }).output();
    assertEquals(
      result.signal,
      'SIGKILL',
      new TextDecoder().decode(result.stderr),
    );
    const store = await openStore(root);
    try {
      assertEquals(
        await rawSql(store).all(
          'SELECT DISTINCT owner_user_id FROM player_state',
        ),
        [{ owner_user_id: null }],
      );
    } finally {
      await store.close();
    }
    assertReleaseRowsKept(old, await contents(root));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
