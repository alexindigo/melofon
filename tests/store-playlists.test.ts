import { assert, assertEquals, assertRejects } from '@std/assert';
import { createPlaylistsStore } from '../src/store/playlists.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { domainFixture } from './helpers/store.ts';

async function fixture() {
  const t = await domainFixture(createPlaylistsStore);
  await t.run("UPDATE files SET duration_ms = 1250 WHERE id = 'song'");
  await t.run(
    "INSERT INTO files (id, path, duration_ms) VALUES ('second', '/second', 2750)",
  );
  return t;
}

Deno.test('playlist version migration preserves v0.5.x playlist rows and occurrences', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'playlist-migration-' });
  try {
    const store = await openStore(dir);
    try {
      const q = rawSql(store);
      // Model a v0.5.x database: the playlist tables exist without a version.
      await q.run('ALTER TABLE playlists DROP COLUMN IF EXISTS version');
      await q.run("DELETE FROM migrations WHERE id = 'playlists-version-001'");
      await q.run(`INSERT INTO users (id, name, password_enc, role, created_at)
        VALUES ('owner', 'alice', 'unused', 'user', now())`);
      await q.run(`INSERT INTO files (id, path) VALUES ('track', '/track')`);
      await q.run(
        `INSERT INTO playlists (id, user_id, name, comment, public, created_at, changed_at)
        VALUES ('list', 'owner', 'Old Mix', 'Keep me', true, to_timestamp(1), to_timestamp(2))`,
      );
      await q.run(`INSERT INTO playlist_tracks (playlist_id, position, track_id)
        VALUES ('list', 0, 'track'), ('list', 1, 'missing'), ('list', 2, 'track')`);
    } finally {
      await store.close();
    }
    const upgraded = await openStore(dir);
    try {
      const playlist = await upgraded.playlists.get('alice', 'list');
      assert(playlist);
      assertEquals(playlist.version, 0);
      assertEquals([playlist.name, playlist.comment, playlist.public], [
        'Old Mix',
        'Keep me',
        true,
      ]);
      assertEquals([playlist.createdAtMs, playlist.changedAtMs], [1000, 2000]);
      assertEquals(playlist.trackIds, ['track', 'track']);
      assertEquals(
        await rawSql(upgraded).all(
          "SELECT track_id FROM playlist_tracks WHERE playlist_id = 'list' ORDER BY position",
        ),
        [{ track_id: 'track' }, { track_id: 'missing' }, { track_id: 'track' }],
      );
      await upgraded.playlists.update('alice', 'list', { name: 'Renamed' });
    } finally {
      await upgraded.close();
    }
    const reopened = await openStore(dir);
    try {
      assertEquals((await reopened.playlists.get('alice', 'list'))?.version, 1);
    } finally {
      await reopened.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store own-only stable ID reads survive rename/name reuse and reject missing owners', async () => {
  const t = await fixture();
  try {
    const { after: own } = await t.domain.create('alice', 'Own', ['song']);
    const { after: other } = await t.domain.create('bob', 'Other public', [
      'second',
    ], true);
    await t.run(
      "UPDATE users SET name = 'renamed', role = 'admin' WHERE id = 'u'",
    );
    await t.run("UPDATE users SET name = 'alice' WHERE id = 'v'");
    assertEquals((await t.domain.listOwnedBy('u')).map((row) => row.id), [
      own.id,
    ]);
    assertEquals((await t.domain.getOwnedBy('u', own.id))?.trackIds, ['song']);
    assertEquals(await t.domain.getOwnedBy('u', other.id), null);
    assertEquals(await t.domain.listOwnedBy('missing'), []);
    assertEquals(await t.domain.getOwnedBy('missing', own.id), null);
    await t.run("DELETE FROM users WHERE id = 'u'");
    assertEquals(await t.domain.listOwnedBy('u'), []);
    assertEquals(await t.domain.getOwnedBy('u', own.id), null);
  } finally {
    await t.close();
  }
});

for (const operation of ['create', 'setTracks', 'update', 'delete'] as const) {
  Deno.test(`store playlist ${operation} rolls back when publication facts cannot be read`, async () => {
    let failRoleRead = false;
    const t = await domainFixture((engine) =>
      createPlaylistsStore({
        ...engine,
        exclusive: (fn) =>
          engine.exclusive((q) =>
            fn({
              ...q,
              all<T>(...args: Parameters<typeof q.all>): Promise<T[]> {
                const [sql] = args;
                if (failRoleRead && sql.startsWith('SELECT role FROM users')) {
                  return Promise.reject(
                    new Error('publication facts unavailable'),
                  );
                }
                return q.all<T>(...args);
              },
            })
          ),
      })
    );
    try {
      const { after: row } = await t.domain.create('alice', 'Original', [
        'song',
      ]);
      const before = await t.domain.list('alice');
      failRoleRead = true;
      await assertRejects(
        () =>
          operation === 'create'
            ? t.domain.create('alice', 'Lost', [])
            : operation === 'setTracks'
            ? t.domain.setTracks('alice', row.id, [])
            : operation === 'update'
            ? t.domain.update('alice', row.id, { name: 'Lost' })
            : t.domain.delete('alice', row.id),
        Error,
        'publication facts unavailable',
      );
      assertEquals(await t.domain.list('alice'), before);
      assertEquals(await t.domain.get('alice', row.id), row);
    } finally {
      await t.close();
    }
  });
}

// Real DuckDB constraint failures, not a mocked connection/commit. The fixture
// alone adds referential integrity to force failures after earlier writes.
async function constrainTracks(t: Awaited<ReturnType<typeof fixture>>) {
  await t.run('DROP TABLE playlist_tracks');
  await t.run(`CREATE TABLE playlist_tracks (
    playlist_id VARCHAR NOT NULL,
    position INTEGER NOT NULL,
    track_id VARCHAR NOT NULL REFERENCES files(id),
    PRIMARY KEY (playlist_id, position)
  )`);
}

Deno.test('store.playlists.list sorts owned playlists and returns numeric aggregates', async () => {
  const t = await fixture();
  try {
    const { after: z } = await t.domain.create('alice', 'Z', [
      'song',
      'song',
      'missing',
    ]);
    const { after: a } = await t.domain.create('alice', "A'", []);
    await t.domain.create('bob', 'B', ['second']);
    assertEquals(await t.domain.list('alice'), [
      {
        id: a.id,
        name: "A'",
        comment: null,
        ownerId: 'u',
        owner: 'alice',
        public: false,
        createdAtMs: a.createdAtMs,
        changedAtMs: a.changedAtMs,
        songCount: 0,
        durationMs: 0,
        version: 0,
      },
      {
        id: z.id,
        name: 'Z',
        comment: null,
        ownerId: 'u',
        owner: 'alice',
        public: false,
        createdAtMs: z.createdAtMs,
        changedAtMs: z.changedAtMs,
        songCount: 2,
        durationMs: 2500,
        version: 0,
      },
    ]);
    await assertRejects(() => t.domain.list('unknown'), Error, 'unknown user');
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.get returns visible order and duplicates, retains orphans and scopes to owner', async () => {
  const t = await fixture();
  try {
    const { after: created } = await t.domain.create('alice', 'Mix', [
      'second',
      'song',
      'second',
      "gone'",
    ]);
    assertEquals(await t.domain.get('alice', created.id), created);
    assertEquals(created.trackIds, ['second', 'song', 'second']);
    assertEquals(
      await t.all('SELECT track_id FROM playlist_tracks ORDER BY position'),
      ['second', 'song', 'second', "gone'"].map((track_id) => ({ track_id })),
    );
    assertEquals(created.durationMs, 6750);
    assertEquals(await t.domain.get('bob', created.id), null);
    assertEquals(await t.domain.get('alice', "missing'"), null);
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.create persists metadata and ordered zero-based positions', async () => {
  const t = await fixture();
  try {
    const before = Date.now();
    const receipt = await t.domain.create('alice', "Mix'", ['song', 'second']);
    const row = receipt.after;
    assertEquals(receipt.before, null);
    assertEquals(receipt.ownerIsAdmin, false);
    assert(row.id.length > 0);
    assertEquals(row.name, "Mix'");
    assertEquals(row.comment, null);
    assert(row.createdAtMs >= before && row.createdAtMs <= Date.now());
    assertEquals(row.changedAtMs, row.createdAtMs);
    assertEquals(row.songCount, 2);
    assertEquals(row.durationMs, 4000);
    assertEquals(
      await t.all(
        'SELECT position, track_id FROM playlist_tracks ORDER BY position',
      ),
      [
        { position: 0, track_id: 'song' },
        { position: 1, track_id: 'second' },
      ],
    );
    assertEquals(await t.domain.get('alice', row.id), row);
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.setTracks replaces all positions and guards ownership', async () => {
  const t = await fixture();
  try {
    const { after: row } = await t.domain.create('alice', 'Mix', [
      'song',
      'second',
    ]);
    assertEquals(await t.domain.setTracks('bob', row.id, []), null);
    assertEquals(await t.domain.setTracks('alice', 'missing', []), null);
    const receipt = (await t.domain.setTracks('alice', row.id, [
      'second',
      'second',
      'song',
    ]))!;
    assertEquals(receipt.before, row);
    assertEquals(receipt.ownerIsAdmin, false);
    const changed = receipt.after;
    assertEquals(changed.trackIds, ['second', 'second', 'song']);
    assertEquals(changed.durationMs, 6750);
    assertEquals(changed.createdAtMs, row.createdAtMs);
    assert(changed.changedAtMs >= row.changedAtMs);
    assertEquals(
      (await t.domain.setTracks('alice', row.id, []))!.after.songCount,
      0,
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.update applies metadata, removes original positions and appends without losing order', async () => {
  const t = await fixture();
  try {
    const { after: row } = await t.domain.create('alice', 'Mix', [
      'song',
      'second',
      'song',
    ]);
    assertEquals(await t.domain.update('bob', row.id, { name: 'Other' }), null);
    assertEquals(await t.domain.update('alice', 'missing', {}), null);
    const receipt = (await t.domain.update('alice', row.id, {
      name: "New'",
      comment: "Comment'",
      removeAtPositions: [0, 0, 2, 999, -1],
      addTrackIds: ['song'],
    }))!;
    assertEquals(receipt.before, row);
    const updated = receipt.after;
    assertEquals(receipt.ownerIsAdmin, false);
    assertEquals(updated.name, "New'");
    assertEquals(updated.comment, "Comment'");
    assertEquals(updated.trackIds, ['second', 'song']);
    assertEquals(updated.durationMs, 4000);
    assertEquals(
      (await t.domain.update('alice', row.id, { comment: '' }))!.after.comment,
      '',
    );
    assertEquals((await t.domain.update('alice', row.id, {}))!.after.trackIds, [
      'second',
      'song',
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.delete removes metadata and tracks only for the owner', async () => {
  const t = await fixture();
  try {
    const { after: row } = await t.domain.create('alice', 'Mix', [
      'song',
      'second',
    ]);
    assertEquals(await t.domain.delete('bob', row.id), null);
    assertEquals(await t.domain.delete('alice', 'missing'), null);
    assertEquals(await t.domain.delete('alice', row.id), {
      before: row,
      after: null,
      ownerIsAdmin: false,
    });
    assertEquals(await t.domain.get('alice', row.id), null);
    assertEquals(await t.all('SELECT * FROM playlist_tracks'), []);
    assertEquals(await t.domain.delete('alice', row.id), null);
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.create rolls back metadata and earlier tracks on a real constraint failure', async () => {
  const t = await fixture();
  try {
    await constrainTracks(t);
    await assertRejects(
      () => t.domain.create('alice', 'Lost', ['song', 'missing']),
      Error,
      'Constraint',
    );
    assertEquals(await t.domain.list('alice'), []);
    assertEquals(await t.all('SELECT * FROM playlist_tracks'), []);
    assertEquals(
      (await t.domain.create('alice', 'Next', ['second'])).after.trackIds,
      ['second'],
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.setTracks restores deleted tracks and timestamps on a real constraint failure', async () => {
  const t = await fixture();
  try {
    await constrainTracks(t);
    const { after: row } = await t.domain.create('alice', 'Keep', [
      'song',
      'second',
    ]);
    await assertRejects(
      () => t.domain.setTracks('alice', row.id, ['second', 'missing']),
      Error,
      'Constraint',
    );
    assertEquals(await t.domain.get('alice', row.id), row);
    assertEquals(
      (await t.domain.setTracks('alice', row.id, ['second']))!.after.trackIds,
      ['second'],
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.update restores metadata, tracks and timestamps on a real constraint failure', async () => {
  const t = await fixture();
  try {
    await constrainTracks(t);
    const { after: row } = await t.domain.create('alice', 'Keep', [
      'song',
      'second',
    ]);
    await assertRejects(
      () =>
        t.domain.update('alice', row.id, {
          name: 'Lost',
          comment: 'Lost',
          removeAtPositions: [0],
          addTrackIds: ['missing'],
        }),
      Error,
      'Constraint',
    );
    assertEquals(await t.domain.get('alice', row.id), row);
    assertEquals(
      (await t.domain.update('alice', row.id, { name: 'Next' }))!.after.name,
      'Next',
    );
  } finally {
    await t.close();
  }
});

Deno.test('store.playlists.delete restores earlier track deletion when a real dependent row blocks metadata deletion', async () => {
  const t = await fixture();
  try {
    const { after: row } = await t.domain.create('alice', 'Keep', [
      'song',
      'second',
    ]);
    await t.run(
      'CREATE TABLE playlist_reference (playlist_id VARCHAR REFERENCES playlists(id))',
    );
    await t.run(`INSERT INTO playlist_reference VALUES ('${row.id}')`);
    await assertRejects(
      () => t.domain.delete('alice', row.id),
      Error,
      'Constraint',
    );
    assertEquals(await t.domain.get('alice', row.id), row);
    await t.run('DELETE FROM playlist_reference');
    assertEquals(await t.domain.delete('alice', row.id), {
      before: row,
      after: null,
      ownerIsAdmin: false,
    });
  } finally {
    await t.close();
  }
});
