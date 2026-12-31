import { assert, assertEquals, assertRejects } from '@std/assert';
import { createNotify, type NotifyFn } from '../src/notify.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createRadio } from '../src/radio.ts';
import { authFixture } from './helpers/authentication.ts';
import { rawSql } from '../src/store/testing.ts';

async function fixture() {
  const notify = createNotify();
  const f = await authFixture(notify);
  const owner = await f.auth.users.create(f.admin.id, {
    username: 'owner',
    password: 'password-owner',
    role: 'user',
  });
  await f.auth.users.create(f.admin.id, {
    username: 'other',
    password: 'password-other',
    role: 'user',
  });
  const events: Parameters<NotifyFn>[] = [];
  notify.subscribe((...event) => {
    if (event[0].includes('library')) events.push(event);
  });
  return { ...f, owner, events, playlists: createPlaylists(f.store, notify) };
}

function expectPublication(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  audiences: Parameters<NotifyFn>[2][],
) {
  assertEquals(
    f.events.splice(0),
    audiences.map((audience) => [['library'], { playlists: [id] }, audience]),
  );
}

Deno.test('playlist publication uses old/new visibility and stable owner, including admin deletion', async () => {
  const f = await fixture();
  try {
    const privateAudience = [{ userId: f.owner.id }, 'admins'] as const;
    const row = await f.playlists.create('owner', 'Private', []);
    expectPublication(f, row.id, [...privateAudience]);
    await f.playlists.update('owner', row.id, { name: 'Edited' });
    expectPublication(f, row.id, [...privateAudience]);
    await f.playlists.setTracks('owner', row.id, []);
    expectPublication(f, row.id, [...privateAudience]);
    await f.playlists.update('owner', row.id, { public: true });
    expectPublication(f, row.id, ['all']);
    await f.playlists.update('owner', row.id, { comment: 'Public edit' });
    expectPublication(f, row.id, ['all']);
    await f.playlists.setTracks('owner', row.id, [], false);
    expectPublication(f, row.id, ['all']);
    assertEquals(await f.playlists.delete('admin', row.id), true);
    expectPublication(f, row.id, [...privateAudience]);

    const publicRow = await f.playlists.create('owner', 'Public', [], true);
    expectPublication(f, publicRow.id, ['all']);
    await f.playlists.delete('owner', publicRow.id);
    expectPublication(f, publicRow.id, ['all']);
    const ownPrivate = await f.playlists.create('owner', 'Delete own', []);
    expectPublication(f, ownPrivate.id, [...privateAudience]);
    await f.playlists.delete('owner', ownPrivate.id);
    expectPublication(f, ownPrivate.id, [...privateAudience]);
    const adminRow = await f.playlists.create('admin', 'Admin private', []);
    const adminAudience = [{ userId: f.admin.id }, 'admins'] as const;
    expectPublication(f, adminRow.id, [...adminAudience]);
    await f.playlists.update('admin', adminRow.id, { name: 'Admin edit' });
    expectPublication(f, adminRow.id, [...adminAudience]);
    await f.playlists.delete('admin', adminRow.id);
    expectPublication(f, adminRow.id, [...adminAudience]);
  } finally {
    await f.close();
  }
});

for (const username of ['owner', 'admin']) {
  for (const public_ of [false, true]) {
    Deno.test(`playlist committed receipts publish for ${username}, public=${public_}, with user lookup unavailable`, async () => {
      const f = await fixture();
      const byId = f.store.users.byId;
      try {
        await rawSql(f.store).run(
          "INSERT INTO files (id, path) VALUES ('receipt-song', '/receipt-song')",
        );
        f.store.users.byId = () =>
          Promise.reject(new Error('role lookup unavailable'));
        const ownerId = username === 'admin' ? f.admin.id : f.owner.id;
        const audiences = public_
          ? ['all'] as const
          : [{ userId: ownerId }, 'admins'] as const;
        const row = await f.playlists.create(username, 'Created', [], public_);
        expectPublication(f, row.id, [...audiences]);
        assertEquals(await f.store.playlists.find(row.id), row);
        const updated = await f.playlists.update(username, row.id, {
          name: 'Edited',
        });
        assert(updated && updated !== 'forbidden');
        assertEquals(updated.name, 'Edited');
        assertEquals(await f.store.playlists.find(row.id), updated);
        expectPublication(f, row.id, [...audiences]);
        const replaced = await f.playlists.setTracks(username, row.id, [
          'receipt-song',
        ]);
        assert(replaced && replaced !== 'forbidden');
        assertEquals(replaced.trackIds, ['receipt-song']);
        assertEquals(await f.store.playlists.find(row.id), replaced);
        expectPublication(f, row.id, [...audiences]);
        assertEquals(await f.playlists.delete(username, row.id), true);
        assertEquals(await f.store.playlists.find(row.id), null);
        expectPublication(f, row.id, [...audiences]);
      } finally {
        f.store.users.byId = byId;
        await f.close();
      }
    });
  }
}

Deno.test('playlist reads, missing, denied and rolled-back mutations never publish', async () => {
  const f = await fixture();
  try {
    const row = await f.playlists.create('owner', 'Public', [], true);
    f.events.length = 0;
    await f.playlists.get('owner', row.id);
    await f.playlists.visible('other');
    assertEquals(await f.playlists.update('other', row.id, {}), 'forbidden');
    assertEquals(await f.playlists.setTracks('other', row.id, []), 'forbidden');
    assertEquals(await f.playlists.delete('other', row.id), 'forbidden');
    assertEquals(await f.playlists.update('owner', 'missing', {}), null);
    assertEquals(await f.playlists.setTracks('owner', 'missing', []), null);
    assertEquals(await f.playlists.delete('owner', 'missing'), false);
    const sql = rawSql(f.store);
    await sql.run('DROP TABLE playlist_tracks');
    await sql.run(`CREATE TABLE playlist_tracks (
      playlist_id VARCHAR NOT NULL, position INTEGER NOT NULL,
      track_id VARCHAR NOT NULL REFERENCES files(id),
      PRIMARY KEY (playlist_id, position))`);
    await assertRejects(() =>
      f.playlists.create('owner', 'Failure', ['missing'])
    );
    await assertRejects(() =>
      f.playlists.setTracks('owner', row.id, ['missing'])
    );
    await assertRejects(() =>
      f.playlists.update('owner', row.id, {
        public: false,
        addTrackIds: ['missing'],
      })
    );
    await sql.run(
      'CREATE TABLE playlist_reference (id VARCHAR REFERENCES playlists(id))',
    );
    await sql.run(`INSERT INTO playlist_reference VALUES ('${row.id}')`);
    await assertRejects(() => f.playlists.delete('owner', row.id));
    assertEquals((await f.playlists.get('owner', row.id))?.public, true);
    assertEquals(f.events, []);
  } finally {
    await f.close();
  }
});

for (
  const [operation, initiallyPublic] of [
    ['setTracks', false],
    ['update', false],
    ['delete', false],
    ['setTracks', true],
    ['update', true],
    ['delete', true],
  ] as const
) {
  Deno.test(`playlist ${operation} publication uses the atomic prior row after a stale ${initiallyPublic ? 'public' : 'private'} facade read`, async () => {
    const f = await fixture();
    const { find } = f.store.playlists.forWriting;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const row = await f.playlists.create(
        'owner',
        'Initial',
        [],
        initiallyPublic,
      );
      f.events.length = 0;
      f.store.playlists.forWriting.find = async (id) => {
        const snapshot = await find(id);
        held.resolve();
        await release.promise;
        return snapshot;
      };
      const pending = operation === 'setTracks'
        ? f.playlists.setTracks('owner', row.id, [], false)
        : operation === 'update'
        ? f.playlists.update('owner', row.id, { public: false })
        : f.playlists.delete('owner', row.id);
      await held.promise;
      // The intervening store write makes the facade's visibility snapshot stale.
      const receipt = await f.store.playlists.update('owner', row.id, {
        public: !initiallyPublic,
      });
      assertEquals(receipt?.before.public, initiallyPublic);
      assertEquals(receipt?.after.public, !initiallyPublic);
      release.resolve();
      await pending;
      expectPublication(
        f,
        row.id,
        initiallyPublic ? [{ userId: f.owner.id }, 'admins'] : ['all'],
      );
      assertEquals(
        (await find(row.id))?.public ?? null,
        operation === 'delete' ? null : false,
      );
    } finally {
      release.resolve();
      f.store.playlists.forWriting.find = find;
      await f.close();
    }
  });
}

Deno.test('playlist private publication retains owner id across a post-write rename', async () => {
  const f = await fixture();
  const update = f.store.playlists.update;
  try {
    const row = await f.playlists.create('owner', 'Private', []);
    f.events.length = 0;
    f.store.playlists.update = async (...args) => {
      const receipt = await update(...args);
      await rawSql(f.store).run(
        `UPDATE users SET name='renamed', name_key='renamed' WHERE id='${f.owner.id}'`,
      );
      return receipt;
    };
    const edited = await f.playlists.update('owner', row.id, {
      name: 'Edited',
    });
    assert(edited && edited !== 'forbidden');
    expectPublication(f, row.id, [{ userId: f.owner.id }, 'admins']);
  } finally {
    f.store.playlists.update = update;
    await f.close();
  }
});

Deno.test('radio deletion publishes after durability and before failing file retirement', async () => {
  const f = await fixture();
  const remove = f.store.radio.delete;
  try {
    const radio = createRadio(f.store, { dataDir: f.dir, notify: f.notify });
    const row = await radio.create({
      name: 'Radio',
      streamUrl: 'https://radio.test/live',
      homePageUrl: null,
    });
    assert(!('invalid' in row));
    // Initialize file ownership before installing an invalid persisted payload.
    await radio.covers([row.id], 1024, () => Promise.resolve(null));
    f.events.length = 0;
    f.store.radio.delete = () => Promise.reject(new Error('Store unavailable'));
    await assertRejects(() => radio.delete(row.id));
    assertEquals(await radio.get(row.id), row);
    assertEquals(f.events, []);
    f.store.radio.delete = remove;
    await f.store.radio.setArtwork(row.id, '../unsafe-retirement');
    f.events.length = 0;
    await assertRejects(() => radio.delete(row.id));
    assertEquals(await radio.get(row.id), null);
    assertEquals(f.events.splice(0), [
      [['library'], { radioStations: [row.id] }, 'all'],
    ]);
    assertEquals(await radio.delete(row.id), false);
    assertEquals(f.events, []);
  } finally {
    f.store.radio.delete = remove;
    await f.close();
  }
});
