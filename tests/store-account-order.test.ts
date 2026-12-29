import { assertEquals } from '@std/assert';
import { openStore, type Store } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { authFixture } from './helpers/authentication.ts';
import { compareEpochMicros } from '../src/store/timestamp-order.ts';

const early = "TIMESTAMP '2026-12-27 00:00:00.000100'";
const late = "TIMESTAMP '2026-12-27 00:00:00.000900'";

Deno.test('private timestamp ordering compares full signed microseconds, including beyond Number precision', () => {
  for (
    const [a, b, order] of [
      ['0', '0', 0],
      ['-100', '-99', -1],
      ['99', '100', -1],
      ['9007199254740992', '9007199254740993', -1],
      ['9007199254740993', '9007199254740992', 1],
    ] as const
  ) assertEquals(compareEpochMicros(a, b), order);
});

async function checkCredentials(store: Store) {
  assertEquals(
    (await store.users.credentials({ username: 'casefold' }))?.user.id,
    'z-old',
  );
  assertEquals(
    (await store.users.credentials({ username: 'CaseFold' }))?.user.id,
    'z-old',
  );
  assertEquals(
    (await store.users.credentials({ username: 'CASEFOLD' }))?.user.id,
    'a-new',
  );
  const old = (await store.users.credentials({ id: 'z-old' }))!.user;
  const recent = (await store.users.byId('a-new'))!;
  assertEquals(
    old.createdAt,
    recent.createdAt,
    'public timestamps retain milliseconds',
  );
  for (const row of [old, recent, await store.users.get('z-old', 'z-old')]) {
    assertEquals(Object.keys(row).sort(), [
      'createdAt',
      'displayName',
      'email',
      'id',
      'lastAccessAt',
      'lastLoginAt',
      'role',
      'username',
    ]);
  }
}

Deno.test('account credential order keeps sub-millisecond creation precision through publication and reopen without exposing its sort key', async () => {
  const f = await authFixture();
  let reopened: Store | undefined;
  try {
    await rawSql(f.store).run(`INSERT INTO users
      (id,name,password_enc,role,created_at) VALUES
      ('z-old','CaseFold','old','user',${early}),
      ('a-new','CASEFOLD','new','user',${late})`);
    await checkCredentials(f.store);
    await f.store.users.update(f.admin.id, 'z-old', { displayName: 'Updated' });
    await checkCredentials(f.store);
    await f.store.close();
    reopened = await openStore(f.dir);
    await checkCredentials(reopened);
  } finally {
    await reopened?.close();
    await f.close();
  }
});

async function checkSessions(store: Store, userId: string) {
  const sql = await rawSql(store).all<{ id: string }>(
    `SELECT id FROM sessions WHERE user_id='${userId}' ORDER BY created_at,id`,
  );
  const rows = await store.sessions.list(userId);
  assertEquals(rows.map((row) => row.id), sql.map((row) => row.id));
  assertEquals(rows[0].id, 'z-old');
  assertEquals(rows[0].createdAt, rows[1].createdAt);
  for (const row of rows) {
    assertEquals(Object.keys(row).sort(), [
      'createdAt',
      'deviceName',
      'id',
      'lastUsedAt',
      'userAgent',
      'userId',
    ]);
  }
}

Deno.test('session listing keeps SQL timestamp/id order below one millisecond on hydration and reopen', async () => {
  const f = await authFixture();
  let reopened: Store | undefined;
  try {
    await rawSql(f.store).run(`INSERT INTO sessions
      (id,user_id,key_hash,device_name,user_agent,created_at,last_used_at) VALUES
      ('z-old','${f.admin.id}','old','','',${early},${early}),
      ('a-new','${f.admin.id}','new','','',${late},${late}),
      ('b-tie','${f.admin.id}','tie','','',${late},${late})`);
    await checkSessions(f.store, f.admin.id);
    const created = await f.store.sessions.create({
      id: 'new-written',
      userId: f.admin.id,
      keyHash: 'written',
      deviceName: 'Device',
      userAgent: 'order-test',
      now: Date.parse('2026-12-27T00:00:00.001Z'),
    });
    assertEquals(Object.keys(created).sort(), [
      'createdAt',
      'deviceName',
      'id',
      'lastUsedAt',
      'userAgent',
      'userId',
    ]);
    await checkSessions(f.store, f.admin.id);
    await f.store.close();
    reopened = await openStore(f.dir);
    await checkSessions(reopened, f.admin.id);
  } finally {
    await reopened?.close();
    await f.close();
  }
});
