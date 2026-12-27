import { assert, assertEquals, assertRejects } from '@std/assert';
import { createHash } from 'node:crypto';
import { engineForTesting, type Queries } from '../src/store/engine.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { authFixture } from './helpers/authentication.ts';
import { appLogger, createLogger, installLogger } from '../src/logging.ts';

function keyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

function rejectSlots(store: Store) {
  const engine = engineForTesting(store);
  const original = engine.exclusive;
  engine.exclusive = () =>
    Promise.reject(new Error('Account read entered the database lane'));
  return () => engine.exclusive = original;
}

function holdCommit(store: Store) {
  const engine = engineForTesting(store);
  const original = engine.exclusive;
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let callbacks = 0;
  engine.exclusive = (fn) =>
    original((q) =>
      fn({
        ...q,
        afterCommit(publish) {
          callbacks++;
          q.afterCommit(publish);
        },
        async run(sql) {
          if (sql === 'COMMIT') {
            held.resolve();
            await release.promise;
          }
          await q.run(sql);
        },
      })
    );
  return {
    held: held.promise,
    release: release.resolve,
    callbacks: () => callbacks,
    restore: () => engine.exclusive = original,
  };
}

Deno.test('account snapshots read users and sessions without a database slot', async () => {
  const f = await authFixture();
  let restore = () => {};
  try {
    const signed = await f.signIn();
    const expected = await f.auth.sessions.authenticate(signed.key);
    await f.state.getTyped('auth.sessionIdleDays');
    f.state.declare('fixture.user', { type: 'string', reference: 'user' });
    await f.state.set('fixture.user', f.admin.id);
    restore = rejectSlots(f.store);
    assertEquals(await f.auth.sessions.authenticate(signed.key), expected);
    assertEquals(await f.store.users.count(), 1);
    assertEquals(await f.store.users.adminCount(), 1);
    assertEquals(await f.store.users.idForName('admin'), f.admin.id);
    assertEquals(await f.store.users.profile('admin'), {
      username: 'admin',
      role: 'admin',
    });
    assertEquals(await f.store.users.profiles(), [{
      username: 'admin',
      role: 'admin',
    }]);
    assertEquals((await f.store.users.byId(f.admin.id))?.id, f.admin.id);
    assertEquals(
      (await f.auth.users.get(f.admin.id, f.admin.id)).id,
      f.admin.id,
    );
    assertEquals((await f.auth.users.list(f.admin.id)).length, 1);
    assert((await f.store.users.credentials({ username: 'ADMIN' })) !== null);
    assertEquals(await f.store.users.credentials({ username: 'absent' }), null);
    assertEquals((await f.auth.sessions.list(f.admin.id)).length, 1);
    assertEquals(await f.state.userReference('fixture.user'), {
      id: f.admin.id,
      username: 'admin',
    });
  } finally {
    restore();
    await f.close();
  }
});

Deno.test('password and session removal publish in one afterCommit, never before COMMIT', async () => {
  const f = await authFixture();
  const signed = await f.signIn();
  const before = await f.store.users.credentials({ id: f.admin.id });
  const commit = holdCommit(f.store);
  let restoreReads = () => {};
  let change: Promise<unknown> = Promise.resolve();
  try {
    change = f.store.users.setPassword(
      f.admin.id,
      f.admin.id,
      'replacement-encrypted-fixture',
      before!.passwordEnc,
    );
    await commit.held;
    restoreReads = rejectSlots(f.store);
    assertEquals(
      (await f.store.users.credentials({ id: f.admin.id }))?.passwordEnc,
      before!.passwordEnc,
    );
    assert((await f.auth.sessions.authenticate(signed.key)) !== null);
    restoreReads();
    commit.release();
    await change;
    assertEquals(commit.callbacks(), 1);
    assertEquals(
      (await f.store.users.credentials({ id: f.admin.id }))?.passwordEnc,
      'replacement-encrypted-fixture',
    );
    assertEquals(await f.auth.sessions.authenticate(signed.key), null);
    assertEquals(await f.auth.sessions.list(f.admin.id), []);
  } finally {
    restoreReads();
    commit.release();
    await change;
    commit.restore();
    await f.close();
  }
});

function sqlUsers(q: Queries) {
  return q.all<{
    id: string;
    username: string;
    role: 'admin' | 'user';
    displayName: string;
    email: string | null;
    createdAt: number;
    lastLoginAt: number | null;
    lastAccessAt: number | null;
    passwordEnc: string;
  }>(
    `SELECT id, name AS username, role, coalesce(display_name, name) AS displayName,
    email, epoch_ms(created_at)::DOUBLE AS createdAt,
    epoch_ms(last_login_at)::DOUBLE AS lastLoginAt,
    epoch_ms(last_access_at)::DOUBLE AS lastAccessAt,
    password_enc AS passwordEnc FROM users ORDER BY created_at, id`,
  );
}

async function compareAccounts(store: Store) {
  const engine = engineForTesting(store);
  const users = await engine.exclusive(sqlUsers);
  assertEquals(await store.users.count(), users.length);
  assertEquals(
    await store.users.adminCount(),
    users.filter((user) => user.role === 'admin').length,
  );
  for (const row of users) {
    const { passwordEnc, ...profile } = row;
    const iso = (ms: number | null) =>
      ms === null ? null : new Date(ms).toISOString();
    const expected = {
      ...profile,
      createdAt: iso(profile.createdAt),
      lastLoginAt: iso(profile.lastLoginAt),
      lastAccessAt: iso(profile.lastAccessAt),
    };
    assertEquals(await store.users.byId(row.id), expected);
    assertEquals(await store.users.credentials({ id: row.id }), {
      user: expected,
      passwordEnc,
    });
    const sessions = await engine.exclusive((q) =>
      q.all<{
        id: string;
        userId: string;
        deviceName: string;
        userAgent: string;
        createdAt: number;
        lastUsedAt: number;
      }>(`SELECT id, user_id AS userId, device_name AS deviceName,
        user_agent AS userAgent, epoch_ms(created_at)::DOUBLE AS createdAt,
        epoch_ms(last_used_at)::DOUBLE AS lastUsedAt FROM sessions
        WHERE user_id = '${row.id}' ORDER BY created_at, id`)
    );
    assertEquals(
      await store.sessions.list(row.id),
      sessions.map((session) => ({
        ...session,
        createdAt: iso(session.createdAt),
        lastUsedAt: iso(session.lastUsedAt),
      })),
    );
  }
}

Deno.test('account and session writers match SQL after success, refusal and rollback', async () => {
  const f = await authFixture();
  try {
    const user = await f.auth.users.create(f.admin.id, {
      username: 'alice',
      password: 'password-alice',
      role: 'user',
    });
    const create = (id: string) =>
      f.store.sessions.create({
        id,
        userId: user.id,
        keyHash: keyHash(id),
        deviceName: 'Device',
        userAgent: 'snapshot-test',
        now: f.now(),
      });
    for (
      const operation of [
        () =>
          f.store.users.update(f.admin.id, user.id, { displayName: 'Alice' }),
        () => create('first'),
        () => create('second'),
        () =>
          f.store.sessions.replacePlaybackCapabilities(user.id, 'first', '{}'),
        () => f.store.sessions.revokeOwn(user.id, 'first'),
        () => f.store.sessions.revoke(f.admin.id, 'second'),
        () => create('all'),
        () => f.store.sessions.revokeAll(user.id, user.id),
        () => create('password'),
        () =>
          f.store.users.setPassword(
            f.admin.id,
            user.id,
            'encrypted replacement',
          ),
        () => create('deleted'),
      ]
    ) {
      await operation();
      await compareAccounts(f.store);
    }
    for (
      const operation of [
        () => f.store.users.update(user.id, user.id, { role: 'admin' }),
        () => f.store.sessions.revokeOwn(f.admin.id, 'deleted'),
        () => f.store.users.delete(f.admin.id, user.id),
      ]
    ) {
      await assertRejects(operation);
      await compareAccounts(f.store);
    }
    const engine = engineForTesting(f.store), original = engine.exclusive;
    for (
      const operation of [
        () => f.store.users.update(f.admin.id, user.id, { role: 'admin' }),
        () => f.store.sessions.revoke(f.admin.id, 'deleted'),
        () => f.store.users.setPassword(f.admin.id, user.id, 'lost'),
        () => f.store.users.delete(user.id, f.admin.id),
      ]
    ) {
      let armed = true;
      engine.exclusive = (fn) =>
        original((q) =>
          fn({
            ...q,
            run(sql) {
              if (armed && sql === 'COMMIT') {
                armed = false;
                return Promise.reject(new Error('account rollback'));
              }
              return q.run(sql);
            },
          })
        );
      try {
        await assertRejects(operation, Error, 'account rollback');
      } finally {
        engine.exclusive = original;
      }
      await compareAccounts(f.store);
    }
    await f.store.users.delete(user.id, f.admin.id);
    await compareAccounts(f.store);
    assertEquals(await f.store.users.byId(user.id), null);
    assertEquals(
      (await f.store.sessions.authenticate(
        keyHash('deleted'),
        f.now(),
        0,
        60000,
      ))
        .auth,
      null,
    );
    await rawSql(f.store).run(
      `UPDATE users SET display_name = 'raw' WHERE id = '${f.admin.id}'`,
    );
    assertEquals((await f.store.users.byId(f.admin.id))?.displayName, 'raw');
  } finally {
    await f.close();
  }
});

Deno.test('waiting touches coalesce, never regress roles, and cannot resurrect deleted identities', async () => {
  const f = await authFixture();
  let commit: ReturnType<typeof holdCommit> | undefined;
  try {
    const user = await f.auth.users.create(f.admin.id, {
      username: 'touched',
      password: 'password-touched',
      role: 'admin',
    });
    const signed = await f.signIn('touched', 'password-touched');
    const engine = engineForTesting(f.store);
    const original = engine.exclusive;
    let slots = 0;
    engine.exclusive = (fn) => {
      slots++;
      return original(fn);
    };
    commit = holdCommit(f.store);
    const demotion = f.store.users.update(f.admin.id, user.id, {
      role: 'user',
    });
    await commit.held;
    f.advance(60000);
    await f.auth.sessions.authenticate(signed.key);
    await f.auth.users.noteAccess(user.id);
    const afterFirst = slots;
    f.advance(60000);
    await f.auth.sessions.authenticate(signed.key);
    await f.auth.users.noteAccess(user.id);
    assertEquals(slots, afterFirst, 'one waiting slot per session/user');
    assertEquals((await f.store.users.byId(user.id))?.role, 'admin');
    commit.release();
    await demotion;
    assertEquals((await f.store.users.byId(user.id))?.role, 'user');
    await engine.exclusive(async () => {});
    assertEquals(
      (await f.auth.sessions.authenticate(signed.key))?.user.role,
      'user',
    );
    assertEquals(
      (await f.auth.sessions.list(user.id))[0].lastUsedAt,
      new Date(f.now()).toISOString(),
    );
    assertEquals(
      (await f.store.users.byId(user.id))?.lastAccessAt,
      new Date(f.now()).toISOString(),
    );
    await compareAccounts(f.store);
    commit.restore();
    commit = holdCommit(f.store);
    const deletion = f.store.users.delete(user.id, f.admin.id);
    await commit.held;
    f.advance(60000);
    await f.auth.sessions.authenticate(signed.key);
    await f.auth.users.noteAccess(user.id);
    commit.release();
    await deletion;
    assertEquals(await f.auth.sessions.authenticate(signed.key), null);
    assertEquals(await f.store.users.byId(user.id), null);
    await engine.exclusive(async () => {});
    assertEquals(await f.auth.sessions.authenticate(signed.key), null);
    assertEquals(await f.store.users.byId(user.id), null);
    assertEquals(
      await rawSql(f.store).all(
        `SELECT id FROM sessions WHERE user_id = '${user.id}'`,
      ),
      [],
    );
  } finally {
    commit?.release();
    commit?.restore();
    await f.close();
  }
});

Deno.test('idle expiry refuses once despite failed deletion, including after restart', async () => {
  const f = await authFixture();
  let reopened: Store | undefined;
  const engine = engineForTesting(f.store), original = engine.exclusive;
  try {
    const signed = await f.signIn();
    f.advance(86400000);
    assert(
      (await f.auth.sessions.authenticate(signed.key, { touch: false })) !==
        null,
    );
    await f.state.set('auth.sessionIdleDays', '1');
    let deletes = 0;
    engine.exclusive = (fn) =>
      original((q) =>
        fn({
          ...q,
          run(sql) {
            if (sql.startsWith('DELETE FROM sessions')) {
              deletes++;
              return Promise.reject(new Error('expiry delete failed'));
            }
            return q.run(sql);
          },
        })
      );
    const ended: unknown[] = [];
    f.auth.sessions.onSessionsEnded((event) => ended.push(event));
    assertEquals(await f.auth.sessions.authenticate(signed.key), null);
    assertEquals(await f.auth.sessions.authenticate(signed.key), null);
    await original(async () => {});
    assertEquals(deletes, 1);
    assertEquals(ended, [{
      userId: f.admin.id,
      sessionIds: [signed.session.id],
    }]);
    engine.exclusive = original;
    await f.store.close();
    reopened = await openStore(f.dir);
    const result = await reopened.sessions.authenticate(
      keyHash(signed.key),
      f.now(),
      86400000,
      60000,
    );
    assertEquals(result.auth, null);
    await reopened.close();
  } finally {
    engine.exclusive = original;
    await reopened?.close();
    await f.close();
  }
});

Deno.test('accepted touches drain at close and returned account/session rows are independent', async () => {
  const f = await authFixture();
  let reopened: Store | undefined;
  try {
    const signed = await f.signIn();
    const user = (await f.store.users.byId(f.admin.id))!;
    user.role = 'user';
    const list = await f.store.sessions.list(f.admin.id);
    list[0].deviceName = 'mutated';
    assertEquals((await f.store.users.byId(f.admin.id))?.role, 'admin');
    assertEquals(
      (await f.store.sessions.list(f.admin.id))[0].deviceName,
      'Device',
    );
    f.advance(60000);
    await f.auth.sessions.authenticate(signed.key);
    await f.auth.users.noteAccess(f.admin.id);
    await f.store.close();
    await assertRejects(() => f.store.users.count(), Error, 'Store is closed');
    await assertRejects(
      () => f.store.sessions.list(f.admin.id),
      Error,
      'Store is closed',
    );
    reopened = await openStore(f.dir);
    assertEquals(
      (await reopened.users.byId(f.admin.id))?.lastAccessAt,
      new Date(f.now()).toISOString(),
    );
    assertEquals(
      (await reopened.sessions.list(f.admin.id))[0].lastUsedAt,
      new Date(f.now()).toISOString(),
    );
  } finally {
    await reopened?.close();
    await f.close();
  }
});

Deno.test('two old-password sign-ins and a password replacement serialize their proofs', async () => {
  const f = await authFixture();
  const commit = holdCommit(f.store);
  let password: Promise<unknown> = Promise.resolve();
  try {
    const before = (await f.store.users.credentials({ id: f.admin.id }))!;
    password = f.store.users.setPassword(
      f.admin.id,
      f.admin.id,
      'changed',
      before.passwordEnc,
    );
    await commit.held;
    const signIns = ['racing-a', 'racing-b'].map((id) =>
      f.store.sessions.create({
        id,
        userId: f.admin.id,
        keyHash: keyHash(id),
        now: f.now(),
        deviceName: 'racing',
        userAgent: 'test',
      }, before.passwordEnc)
    );
    const results = Promise.allSettled(signIns);
    commit.release();
    await password;
    assertEquals((await results).map((result) => result.status), [
      'rejected',
      'rejected',
    ]);
    assertEquals(await f.store.sessions.list(f.admin.id), []);
  } finally {
    commit.release();
    await password;
    commit.restore();
    await f.close();
  }
});

Deno.test('failed touches log, stay monotone, and retry at the next interval only', async () => {
  const previous = appLogger();
  const log = createLogger({ sinks: { stdout: () => {}, stderr: () => {} } });
  installLogger(log);
  const f = await authFixture();
  const engine = engineForTesting(f.store), original = engine.exclusive;
  try {
    const signed = await f.signIn();
    let fail = true, writes = 0;
    engine.exclusive = (fn) =>
      original((q) =>
        fn({
          ...q,
          run(sql) {
            if (
              /^UPDATE (users SET last_access_at|sessions SET last_used_at)/
                .test(sql)
            ) {
              writes++;
              if (fail) return Promise.reject(new Error('touch failed'));
            }
            return q.run(sql);
          },
        })
      );
    f.advance(60000);
    await f.auth.sessions.authenticate(signed.key);
    await f.auth.users.noteAccess(f.admin.id);
    await original(async () => {});
    await log.flush();
    assertEquals(writes, 2);
    assertEquals(
      log.records({ limit: 100 }).records.filter((r) =>
        r.event === 'persistence_failed'
      )
        .length,
      2,
    );
    const timestamp = new Date(f.now()).toISOString();
    f.advance(-1);
    await f.auth.sessions.authenticate(signed.key);
    await f.auth.users.noteAccess(f.admin.id);
    assertEquals(writes, 2);
    assertEquals(
      (await f.store.sessions.list(f.admin.id))[0].lastUsedAt,
      timestamp,
    );
    assertEquals(
      (await f.store.users.byId(f.admin.id))?.lastAccessAt,
      timestamp,
    );
    fail = false;
    f.advance(60001);
    await f.auth.sessions.authenticate(signed.key);
    await f.auth.users.noteAccess(f.admin.id);
    await original(async () => {});
    assertEquals(writes, 4);
    await compareAccounts(f.store);
  } finally {
    engine.exclusive = original;
    await f.close();
    await log.flush();
    installLogger(previous);
  }
});
