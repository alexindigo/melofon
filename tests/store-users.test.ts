import { assertEquals, assertRejects } from '@std/assert';
import { createUsersStore } from '../src/store/users.ts';
import { domainFixture } from './helpers/store.ts';

Deno.test('store.users.count observes persisted users as a number', async () => {
  const t = await domainFixture(createUsersStore);
  try {
    assertEquals(await t.domain.count(), 2);
  } finally {
    await t.close();
  }
});

Deno.test('store.users.seedFirst is atomic and concurrent seeds insert once', async () => {
  const t = await domainFixture(createUsersStore);
  try {
    await t.run('DELETE FROM users');
    t.failCommit();
    await assertRejects(
      () => t.domain.seedFirst('lost', 'lost', 'lost'),
      Error,
      'injected',
    );
    assertEquals(await t.domain.count(), 0);
    await Promise.all(
      Array.from(
        { length: 20 },
        (_, i) => t.domain.seedFirst(`u${i}`, `name${i}`, 'secret'),
      ),
    );
    assertEquals(await t.domain.count(), 1);
    assertEquals(await t.domain.passwordForName('name0'), 'secret');
  } finally {
    await t.close();
  }
});

Deno.test('store.users.passwordForName returns only the encrypted password or null', async () => {
  const t = await domainFixture(createUsersStore);
  try {
    assertEquals(await t.domain.passwordForName('alice'), 'encrypted');
    assertEquals(await t.domain.passwordForName("alice' OR true --"), null);
  } finally {
    await t.close();
  }
});

Deno.test('store.users.passwordToken retains DuckDB md5 semantics and escaping', async () => {
  const t = await domainFixture(createUsersStore);
  try {
    assertEquals(
      await t.domain.passwordToken('abc'),
      '900150983cd24fb0d6963f7d28e17f72',
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.users.delete rolls back or removes exactly the target account and its data', async () => {
  const t = await domainFixture(createUsersStore);
  try {
    await t.run("UPDATE users SET role = 'admin' WHERE id = 'u'");
    const records = [
      [
        'sessions',
        'id, user_id, key_hash, device_name, user_agent, created_at, last_used_at',
        "id, id, id, '', '', now(), now()",
      ],
      [
        'user_preferences',
        'user_id, key, value, revision, updated_at',
        "id, 'theme', NULL, 1, now()",
      ],
      [
        'listens',
        'user_id, track_id, played_at, source',
        "id, 'song', now(), 'test'",
      ],
      [
        'stars',
        'user_id, target_id, target_type, starred_at',
        "id, 'song', 'track', now()",
      ],
      [
        'star_events',
        'user_id, target_id, target_type, action, occurred_at',
        "id, 'song', 'track', 'star', now()",
      ],
      ['ratings', 'user_id, target_id, rating', "id, 'song', 5"],
      [
        'playlists',
        'id, user_id, name, created_at, changed_at',
        "id, id, 'Test', now(), now()",
      ],
      ['play_queues', 'user_id, changed_at, track_ids', "id, now(), ['song']"],
      ['play_queue_versions', 'user_id, version', 'id, 1'],
      [
        'bookmarks',
        'user_id, track_id, position_ms, created_at, changed_at',
        "id, 'song', 100, now(), now()",
      ],
      [
        'now_playing',
        'user_id, client, track_id, started_at',
        "id, 'player', 'song', now()",
      ],
      ['client_players', 'user_id, client', "id, 'player'"],
      [
        'shares',
        'id, user_id, description, resource_type, resource_ids, downloadable, created_ms, updated_ms, visit_count',
        "id, id, '', 'playlist', [id], true, 1, 1, 0",
      ],
      [
        'hat_records',
        'hat, owner_scope, key, kind, payload',
        "'hat', id, 'key', 'data', 'null'",
      ],
    ];
    for (const [table, columns, values] of records) {
      await t.run(
        `INSERT INTO ${table} (${columns}) SELECT ${values} FROM users`,
      );
    }
    await t.run(
      "INSERT INTO playlist_tracks SELECT id, 0, 'song' FROM playlists",
    );
    await t.run(
      "INSERT INTO hat_records VALUES ('hat', '', 'key', 'data', 'null')",
    );
    const owners = async () => {
      const tables = records.map(([table]) => [
        table,
        table === 'hat_records' ? 'owner_scope' : 'user_id',
      ]);
      tables.push(['playlist_tracks', 'playlist_id'], ['users', 'id']);
      return await Promise.all(
        tables.map(async ([table, column]) =>
          (await t.all<{ owner: string }>(
            `SELECT ${column} AS owner FROM ${table} ORDER BY owner`,
          )).map((row) => row.owner)
        ),
      );
    };
    const original = await owners();
    await assertRejects(() => t.domain.delete('u'), Error, 'last_admin');
    await assertRejects(() => t.domain.delete('u', 'u'), Error, 'forbidden');
    await assertRejects(() => t.domain.delete('u', 'v'), Error, 'forbidden');
    t.failCommit();
    await assertRejects(() => t.domain.delete('v', 'u'), Error, 'injected');
    assertEquals(await owners(), original);
    const deleted = await t.domain.delete('v', 'u');
    assertEquals(deleted.sessionIds, ['v']);
    assertEquals(deleted.hadAppReports, true);
    assertEquals(deleted.hatRecords.map((row) => row.ownerScope), ['v']);
    assertEquals(
      await owners(),
      original.map((rows) => rows.filter((id) => id !== 'v')),
    );
    await assertRejects(() => t.domain.delete('v', 'u'), Error, 'not_found');
  } finally {
    await t.close();
  }
});

Deno.test('store.users.delete and demotion cannot remove both admins', async () => {
  const t = await domainFixture(createUsersStore);
  try {
    await t.run("UPDATE users SET role = 'admin'");
    const removed = await Promise.allSettled([
      t.domain.delete('v', 'u'),
      t.domain.update('u', 'u', { role: 'user' }),
    ]);
    assertEquals(
      removed.filter((result) => result.status === 'fulfilled').length,
      1,
    );
    assertEquals(await t.domain.adminCount(), 1);
  } finally {
    await t.close();
  }
});
