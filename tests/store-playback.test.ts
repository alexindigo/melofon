import { assert, assertEquals, assertRejects } from '@std/assert';
import { createPlaybackStore } from '../src/store/playback.ts';
import { domainFixture } from './helpers/store.ts';
import { songQueue } from './helpers/queue.ts';
import { stopped } from './helpers/queue.ts';
import type { QueueSnapshot } from '../src/queue-source.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql, rawSqlThenClose } from '../src/store/testing.ts';
import { atomic, engineForTesting } from '../src/store/engine.ts';
import { createPlayer, planRestore } from '../src/player.ts';
import {
  oldReserveQueueIds,
  oldSaveQueue,
  oldSaveState,
} from './helpers/owner-entry-v058.ts';

Deno.test('store.playback.saveQueue replaces zero-based positions, preserves duplicates and orphan ids, and clears', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    await t.domain.saveQueue(1, songQueue(['old']));
    const queue = songQueue(["missing'", 'song', "missing'"]);
    await t.domain.saveQueue(1, queue);
    assertEquals(await t.domain.loadQueue(1), queue);
    assertEquals(await t.all('SELECT pos FROM server_queue ORDER BY pos'), [
      { pos: 0 },
      { pos: 1 },
      { pos: 2 },
    ]);
    await t.domain.saveQueue(1, songQueue([]));
    assertEquals(await t.domain.loadQueue(1), { ...songQueue([]), nextId: 4 });
  } finally {
    await t.close();
  }
});

Deno.test('store.playback.loadQueue returns empty or typed references ordered by position', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    assertEquals(await t.domain.loadQueue(1), songQueue([]));
    await t.run(
      `INSERT INTO server_queue (player_id, pos, entry_id, reference_kind, reference_value)
       VALUES (1, 8, 3, 'song', 'last'), (1, 2, 1, 'song', 'first'), (1, 5, 2, 'song', 'middle')`,
    );
    await t.run('UPDATE server_queue_state SET version = 1');
    await t.run('UPDATE server_queue_allocator SET next_id = 4');
    assertEquals(
      await t.domain.loadQueue(1),
      songQueue(['first', 'middle', 'last']),
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playback.saveState upserts the player, truncates positions and records fresh epoch milliseconds', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    const before = Date.now();
    const snapshot = {
      state: 'play' as const,
      currentIndex: 2.9,
      positionMs: 12345678901.9,
      repeat: 'single' as const,
      shuffle: true,
      consume: true,
    };
    await t.domain.saveState(1, snapshot);
    const saved = (await t.domain.loadPlayerState(1))!;
    assert(saved.updatedAtMs >= before && saved.updatedAtMs <= Date.now());
    assertEquals(saved, {
      ...snapshot,
      currentIndex: 2,
      positionMs: 12345678901,
      updatedAtMs: saved.updatedAtMs,
    });
    await t.domain.saveState(1, {
      state: 'stop',
      currentIndex: null,
      positionMs: 0,
      repeat: 'off',
      shuffle: false,
      consume: false,
    });
    assertEquals(
      await t.all(
        'SELECT player_id AS id, state, current_index, position_ms, repeat, shuffle, consume FROM player_state',
      ),
      [{
        id: 1,
        state: 'stop',
        current_index: null,
        position_ms: 0,
        repeat: 'off',
        shuffle: false,
        consume: false,
      }],
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playback.loadPlayerState handles absent and nullable legacy fields as plain data', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    assertEquals(await t.domain.loadPlayerState(1), null);
    await t.run(
      "INSERT INTO player_state (player_id, state) VALUES (1, 'pause')",
    );
    assertEquals(await t.domain.loadPlayerState(1), {
      state: 'pause',
      currentIndex: null,
      positionMs: 0,
      repeat: 'off',
      shuffle: false,
      consume: false,
      updatedAtMs: 0,
    });
  } finally {
    await t.close();
  }
});

Deno.test('store.playback.saveOutput upserts every remote field and clears absent optional identity', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    await t.domain.saveOutput({
      id: "remote'",
      name: "Name'",
      type: "AirPlay'",
      host: "host'",
      port: 7000.9,
      selected: true,
      volume: 42.9,
      model: "Model'",
      connectionStrategy: 'owntone',
    });
    assertEquals(await t.domain.loadOutputs(), [{
      id: "remote'",
      name: "Name'",
      type: "AirPlay'",
      host: "host'",
      port: 7000,
      selected: true,
      volume: 42,
      model: "Model'",
      connectionStrategy: 'owntone',
    }]);
    const replacement = {
      id: "remote'",
      name: 'New',
      type: 'Other',
      selected: false,
      volume: 9,
      connectionStrategy: 'audiostation',
    };
    await t.domain.saveOutput(replacement);
    assertEquals(await t.domain.loadOutputs(), [replacement]);
    assertEquals(
      await t.all(
        'SELECT host, port, model FROM output_state',
      ),
      [{ host: null, port: null, model: null }],
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playback.loadOutputs converts null identity and returns strategy data for service validation', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    assertEquals(await t.domain.loadOutputs(), []);
    await t.run(
      `INSERT INTO output_state (id, player_id, volume, connection_strategy)
       VALUES ('legacy', NULL, 100, NULL), ('corrupt', 1, 7, 'corrupt')`,
    );
    assertEquals(
      (await t.domain.loadOutputs()).sort((a, b) => a.id.localeCompare(b.id)),
      [{
        id: 'corrupt',
        name: '',
        type: '',
        selected: true,
        volume: 7,
        connectionStrategy: 'corrupt',
      }, {
        id: 'legacy',
        name: '',
        type: '',
        selected: false,
        volume: 100,
      }],
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playback.saveQueue restores the previous queue after real input violates a constraint', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    // Test-only referential constraint triggers a real DuckDB INSERT failure
    // after DELETE. Production queues still permit missing catalog ids.
    await t.run('DROP TABLE server_queue');
    await t.run(`CREATE TABLE server_queue (
      player_id INTEGER NOT NULL,
      pos INTEGER NOT NULL,
      entry_id BIGINT UNIQUE NOT NULL,
      reference_kind VARCHAR NOT NULL,
      reference_value VARCHAR NOT NULL REFERENCES files(id),
      original_pos INTEGER,
      PRIMARY KEY (player_id, pos)
    )`);
    await t.domain.saveQueue(1, songQueue(['song', 'song']));
    await assertRejects(
      () => t.domain.saveQueue(1, songQueue(['song', 'missing'])),
      Error,
      'Constraint',
    );
    assertEquals(await t.domain.loadQueue(1), songQueue(['song', 'song']));
    await t.domain.saveQueue(1, songQueue(['song']));
    assertEquals(await t.domain.loadQueue(1), {
      ...songQueue(['song']),
      nextId: 3,
    });
  } finally {
    await t.close();
  }
});

Deno.test('store.playback upgrades a song-only queue once, preserving order, duplicates and bookmark across reopens', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-queue-upgrade-' });
  let store = await openStore(dir);
  try {
    await store.playback.saveState(1, {
      ...stopped,
      state: 'pause',
      currentIndex: 1,
      positionMs: 4321,
    });
    const saved = await store.playback.loadPlayerState(1);
    await rawSql(store).run(
      "DELETE FROM migrations WHERE id IN ('server-queue-001', 'players-001', 'players-shuffle-001', 'server-queue-episodes-001')",
    );
    await rawSql(store).run('DROP TABLE server_queue');
    await rawSql(store).run('DROP TABLE server_queue_state');
    await rawSql(store).run('DROP TABLE server_queue_allocator');
    await rawSql(store).run(
      'CREATE TABLE server_queue_state (id INTEGER PRIMARY KEY CHECK (id = 1), next_id BIGINT NOT NULL, version BIGINT NOT NULL)',
    );
    await rawSql(store).run(
      'CREATE TABLE server_queue (pos INTEGER PRIMARY KEY, song_id VARCHAR NOT NULL)',
    );
    await rawSql(store).run(
      "INSERT INTO server_queue VALUES (2, 'duplicate'), (0, 'duplicate'), (1, 'middle')",
    );
    await store.close();
    store = await openStore(dir);
    const queue = await store.playback.loadQueue(1);
    assertEquals(queue, songQueue(['duplicate', 'middle', 'duplicate']));
    assertEquals(await store.playback.loadPlayerState(1), saved);
    await store.close();
    store = await openStore(dir);
    assertEquals(
      await store.playback.loadQueue(1),
      queue,
      'ids/allocator unchanged by another upgrade open',
    );
    assertEquals(await store.playback.loadPlayerState(1), saved);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store.playback rolls back queue, allocator, revision and bookmark together on commit failure', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    const original = songQueue(['song']);
    await t.domain.saveQueue(1, original, {
      ...stopped,
      state: 'pause',
      currentIndex: 0,
      positionMs: 55,
    });
    const state = await t.domain.loadPlayerState(1);
    t.failCommit();
    await assertRejects(
      () =>
        t.domain.saveQueue(1, {
          ...songQueue(['other', 'other']),
          nextId: 99,
          version: 8,
        }, stopped),
      Error,
      'injected commit failure',
    );
    assertEquals(await t.domain.loadQueue(1), original);
    assertEquals(await t.domain.loadPlayerState(1), state);
  } finally {
    await t.close();
  }
});

Deno.test('store.playback upgrades a v0.5.5 queue unchanged and then accepts episodes', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-queue-episodes-' });
  let store = await openStore(dir);
  try {
    const other = await store.players.create('Kitchen');
    const q = rawSql(store);
    await q.run(
      "DELETE FROM migrations WHERE id = 'server-queue-episodes-001'",
    );
    await q.run('DROP TABLE server_queue');
    // The exact table v0.5.5 leaves behind (duckdb_tables().sql).
    await q.run(
      `CREATE TABLE server_queue(player_id INTEGER, pos INTEGER, entry_id BIGINT NOT NULL UNIQUE, reference_kind VARCHAR NOT NULL, reference_value VARCHAR NOT NULL, original_pos INTEGER, CHECK((reference_kind IN ('song', 'station', 'url'))), PRIMARY KEY(player_id, pos))`,
    );
    const queue: QueueSnapshot = {
      items: [
        { id: 4, reference: { kind: 'song', id: 'dup' }, originalPos: 1 },
        { id: 9, reference: { kind: 'station', id: 'fm' }, originalPos: 0 },
        { id: 12, reference: { kind: 'url', url: 'http://melofon.home/x#y' } },
        { id: 13, reference: { kind: 'song', id: 'dup' } },
      ],
      nextId: 81,
      version: 29,
    };
    const second: QueueSnapshot = {
      items: [{ id: 70, reference: { kind: 'song', id: 'other' } }],
      nextId: 81,
      version: 3,
    };
    await store.playback.saveQueue(1, queue, {
      ...stopped,
      state: 'pause',
      currentIndex: 1,
      positionMs: 4321,
    });
    await store.playback.saveQueue(other.id, second);
    const saved = await store.playback.loadPlayerState(1);
    const episodes: QueueSnapshot = {
      ...queue,
      items: [{ id: 80, reference: { kind: 'episode', id: 'episode-1' } }],
    };
    await assertRejects(
      () => store.playback.saveQueue(1, episodes),
      Error,
      'CHECK',
    );
    for (let open = 0; open < 2; open++) {
      await store.close();
      store = await openStore(dir);
      assertEquals(await store.playback.loadQueue(1), queue);
      assertEquals(await store.playback.loadQueue(other.id), second);
      assertEquals(await store.playback.loadPlayerState(1), saved);
    }
    await store.playback.saveQueue(1, episodes);
    assertEquals(await store.playback.loadQueue(1), episodes);
    await assertRejects(
      () =>
        store.playback.saveQueue(other.id, {
          ...second,
          items: [{ id: 80, reference: { kind: 'song', id: 'x' } }],
        }),
      Error,
      'Constraint',
      'occurrence ids stay unique across players',
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

const ownedState = {
  ...stopped,
  state: 'pause' as const,
  currentIndex: 0,
  positionMs: 9000,
  ownerUserId: 'alice',
};

Deno.test('store.playback owner binding rejects old-writer index changes and fresh occurrences', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'owner-entry-store-' });
  let store = await openStore(dir);
  try {
    for (const change of ['index', 'same-reference', 'different-reference']) {
      const first = await store.players.reserveQueueIds(3);
      const queue: QueueSnapshot = {
        items: [first, first + 1].map((id) => ({
          id,
          reference: { kind: 'song', id: 'one' },
        })),
        nextId: first + 3,
        version: 1,
      };
      await store.playback.saveQueue(1, queue, ownedState);
      if (change !== 'index') {
        queue.items[0] = {
          id: first + 2,
          reference: {
            kind: 'song',
            id: change === 'same-reference' ? 'one' : 'two',
          },
        };
        await oldSaveQueue(rawSql(store), 1, queue);
      }
      await oldSaveState(rawSql(store), 1, {
        ...ownedState,
        currentIndex: change === 'index' ? 1 : 0,
        positionMs: 60000,
      });
      await store.close();
      store = await openStore(dir);
      const saved = await store.playback.loadPlayerState(1);
      assertEquals(saved?.positionMs, 60000);
      assertEquals(saved?.ownerUserId ?? null, null, change);
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store.playback owner binding preserves same occurrence and old-writer position and freshness', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'owner-entry-same-' });
  let store = await openStore(dir);
  try {
    const queue = songQueue(['one']);
    await store.playback.saveQueue(1, queue, ownedState);
    for (const positionMs of [1000, 60000]) {
      await oldSaveQueue(rawSql(store), 1, queue);
      await oldSaveState(rawSql(store), 1, { ...ownedState, positionMs });
      const expected = await store.playback.loadPlayerState(1);
      assertEquals(expected?.ownerUserId, 'alice');
      assertEquals(expected?.positionMs, positionMs);
      await store.close();
      store = await openStore(dir);
      assertEquals(await store.playback.loadPlayerState(1), expected);
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store.playback owner binding initializes missing developer column without backfill or receipt', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'owner-entry-initialize-' });
  let store = await openStore(dir);
  try {
    await store.playback.saveQueue(1, songQueue(['one']), ownedState);
    const saved = (await store.playback.loadPlayerState(1))!;
    const receipts = await rawSql(store).all(
      'SELECT * FROM migrations ORDER BY id',
    );
    await rawSqlThenClose(store, async (q) => {
      // Model the unreleased owner schema with its existing migration receipt.
      // IF EXISTS lets the same regression reach the old product before RED.
      await q.run(
        'ALTER TABLE player_state DROP COLUMN IF EXISTS owner_entry_id',
      );
    });
    for (let reopen = 0; reopen < 2; reopen++) {
      store = await openStore(dir);
      const { ownerUserId: _owner, ...unowned } = saved;
      assertEquals(await store.playback.loadPlayerState(1), unowned);
      assertEquals(
        await rawSql(store).all(
          'SELECT owner_user_id, owner_entry_id FROM player_state',
        ),
        [{ owner_user_id: 'alice', owner_entry_id: null }],
      );
      assertEquals(
        await rawSql(store).all('SELECT * FROM migrations ORDER BY id'),
        receipts,
      );
      await store.close();
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store.playback owner binding handles null and missing current, clearing and player scoping', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    await t.domain.saveQueue(1, songQueue(['one']), ownedState);
    assertEquals(await t.all('SELECT owner_entry_id FROM player_state'), [{
      owner_entry_id: 1,
    }]);
    await t.domain.saveState(1, { ...ownedState, ownerUserId: null });
    assertEquals(
      await t.all('SELECT owner_user_id, owner_entry_id FROM player_state'),
      [
        { owner_user_id: null, owner_entry_id: null },
      ],
    );
    for (const currentIndex of [null, 5]) {
      await t.domain.saveState(1, { ...ownedState, currentIndex });
      assertEquals(
        (await t.domain.loadPlayerState(1))?.ownerUserId ?? null,
        null,
      );
      assertEquals(await t.all('SELECT owner_entry_id FROM player_state'), [{
        owner_entry_id: null,
      }]);
    }
    await t.domain.saveState(1, ownedState);
    await t.run('DELETE FROM server_queue');
    assertEquals(
      (await t.domain.loadPlayerState(1))?.ownerUserId ?? null,
      null,
    );
    await t.run(
      "INSERT INTO players (id, name, name_key, volume, is_default) VALUES (2, 'Other', 'other', 50, false)",
    );
    await t.run(
      `INSERT INTO server_queue (player_id, pos, entry_id, reference_kind, reference_value)
      VALUES (2, 0, 1, 'song', 'one')`,
    );
    assertEquals(
      (await t.domain.loadPlayerState(1))?.ownerUserId ?? null,
      null,
    );
    await t.domain.saveState(1, ownedState);
    assertEquals(await t.all('SELECT owner_entry_id FROM player_state'), [{
      owner_entry_id: null,
    }]);
  } finally {
    await t.close();
  }
});

Deno.test('store.playback owner binding compares BIGINT identities in SQL without rounding', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    await t.run(
      `INSERT INTO server_queue (player_id, pos, entry_id, reference_kind, reference_value)
      VALUES (1, 0, 9007199254740992, 'song', 'one')`,
    );
    await t.domain.saveState(1, ownedState);
    assertEquals((await t.domain.loadPlayerState(1))?.ownerUserId, 'alice');
    await t.run('UPDATE server_queue SET entry_id = 9007199254740993');
    assertEquals(
      (await t.domain.loadPlayerState(1))?.ownerUserId ?? null,
      null,
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playback owner binding rolls back binding with queue and state and serializes state saves', async () => {
  const t = await domainFixture(createPlaybackStore);
  try {
    const queue = songQueue(['one']);
    await t.domain.saveQueue(1, queue, ownedState);
    const before = await t.domain.loadPlayerState(1);
    t.failCommit();
    await assertRejects(
      () =>
        t.domain.saveQueue(1, {
          items: [{ id: 2, reference: { kind: 'song', id: 'one' } }],
          nextId: 3,
          version: 2,
        }, { ...ownedState, ownerUserId: 'bob' }),
      Error,
      'injected commit failure',
    );
    assertEquals(await t.domain.loadQueue(1), queue);
    assertEquals(await t.domain.loadPlayerState(1), before);
    assertEquals(await t.all('SELECT owner_entry_id FROM player_state'), [{
      owner_entry_id: 1,
    }]);
    await Promise.all([
      t.domain.saveState(1, { ...ownedState, ownerUserId: 'bob' }),
      t.domain.saveState(1, { ...ownedState, positionMs: 1234 }),
    ]);
    assertEquals((await t.domain.loadPlayerState(1))?.ownerUserId, 'alice');
    assertEquals((await t.domain.loadPlayerState(1))?.positionMs, 1234);
    assertEquals(await t.all('SELECT owner_entry_id FROM player_state'), [{
      owner_entry_id: 1,
    }]);
  } finally {
    await t.close();
  }
});

Deno.test('store.playback queue IDs survive current and v0.5.8 clear, reopen, restore and new additions', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'owner-entry-ids-' });
  let store = await openStore(dir);
  try {
    const media = {
      reference: { kind: 'episode' as const, id: 'one' },
      facts: {
        kind: 'episode' as const,
        channelId: 'show',
        title: 'One',
        artistName: 'Show',
        durationMs: 3600000,
      },
    };
    let player = createPlayer();
    let lastId = 0;
    for (const writer of ['current', 'v0.5.8']) {
      const save = async function save() {
        if (writer === 'current') {
          await store.playback.saveQueue(1, player.queueSnapshot(), stopped);
        } else {
          await atomic(engineForTesting(store), async (q) => {
            await oldSaveQueue(q, 1, player.queueSnapshot());
            await oldSaveState(q, 1, stopped);
          });
        }
      };
      const add = async function add() {
        const firstId = writer === 'current'
          ? await store.players.reserveQueueIds(1)
          : await atomic(
            engineForTesting(store),
            (q) => oldReserveQueueIds(q, 1),
          );
        const addition = player.planQueueAddition([media], { firstId });
        const entries = addition.commit([media]);
        assert(entries);
        assert(entries[0].id > lastId, `${writer} reused ${lastId}`);
        lastId = entries[0].id;
        await save();
      };
      const reopenRestore = async function reopenRestore() {
        const before = await store.playback.loadQueue(1);
        await store.close();
        store = await openStore(dir);
        const queue = await store.playback.loadQueue(1);
        assertEquals(queue, before);
        const restored = await planRestore({
          queue,
          saved: await store.playback.loadPlayerState(1),
          resolve: () => Promise.resolve(media),
          nowMs: Date.now(),
          maxAgeMs: 1000,
          selectedOutputPresent: true,
        });
        assert(restored);
        player = createPlayer();
        player.restore(restored);
        assertEquals(player.queueSnapshot(), queue);
      };
      await add();
      await reopenRestore();
      player.queueClear();
      await save();
      const nextId = player.queueSnapshot().nextId;
      assert(nextId > lastId);
      await reopenRestore();
      assertEquals(player.queueSnapshot().nextId, nextId);
      await add();
      await reopenRestore();
    }
    assertEquals(lastId, 4, 'four additions across current and old writers');
    assertEquals((await store.playback.loadQueue(1)).nextId, 5);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
