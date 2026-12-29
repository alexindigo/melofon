import { assert, assertEquals, assertRejects } from '@std/assert';
import { createHash } from 'node:crypto';
import { engineForTesting } from '../src/store/engine.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { reloadTableRows } from '../src/store/table-rows.ts';
import { authFixture } from './helpers/authentication.ts';

function keyHash(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

/** Mutate the real slot's query port so post-write and shutdown work share faults. */
function deleteFault(store: Store) {
  const engine = engineForTesting(store), original = engine.exclusive;
  let failing = true, attempts = 0, failCommit = false;
  engine.exclusive = (fn) =>
    original(async (q) => {
      const run = q.run;
      q.run = function faultedWrite(sql) {
        if (sql.startsWith('DELETE FROM sessions WHERE id =')) {
          attempts++;
          if (failing) return Promise.reject(new Error('expiry delete failed'));
        }
        if (failCommit && sql === 'COMMIT') {
          failCommit = false;
          return Promise.reject(new Error('write commit failed'));
        }
        return run(sql);
      };
      return await fn(q);
    });
  return {
    engine,
    attempts: () => attempts,
    recover() {
      failing = false;
    },
    failCommit() {
      failCommit = true;
    },
    barrier: () => original(async () => {}),
    restore() {
      engine.exclusive = original;
    },
  };
}

async function expiredFixture() {
  const f = await authFixture();
  const signed = await f.signIn();
  await f.state.set('auth.sessionIdleDays', '1');
  f.advance(86400000);
  return { f, signed };
}

for (
  const trigger of [
    'successful write',
    'RETURNING write',
    'raw RETURNING write',
    'shutdown',
  ] as const
) {
  Deno.test(`expired sign-in: failed deletion survives until ${trigger}, then reopen with expiry off refuses it`, async () => {
    const { f, signed } = await expiredFixture();
    const fault = deleteFault(f.store), ended: unknown[] = [];
    f.auth.sessions.onSessionsEnded((event) => ended.push(event));
    let reopened: Store | undefined;
    try {
      assertEquals(await f.auth.sessions.authenticate(signed.key), null);
      assertEquals(await f.auth.sessions.authenticate(signed.key), null);
      await fault.barrier();
      assertEquals(fault.attempts(), 1);
      assertEquals(ended, [{
        userId: f.admin.id,
        sessionIds: [signed.session.id],
      }]);
      // A read, a ping and a write to another store are not retry triggers.
      await f.store.ping();
      await fault.engine.exclusive((q) => q.all('SELECT id FROM sessions'));
      const other = await authFixture();
      try {
        await other.store.state.set('other-store', 'written');
      } finally {
        await other.close();
      }
      assertEquals(fault.attempts(), 1);
      fault.recover();
      if (trigger !== 'shutdown') {
        if (trigger === 'successful write') {
          fault.failCommit();
          await assertRejects(
            () =>
              f.store.users.update(f.admin.id, f.admin.id, {
                displayName: 'rolled back',
              }),
            Error,
            'write commit failed',
          );
          assertEquals(fault.attempts(), 1, 'failed writes do not retry');
          await f.store.state.set('recovered', 'yes');
        } else {
          await fault.engine.exclusive((q) =>
            q[trigger === 'RETURNING write' ? 'all' : 'rawAll'](
              "UPDATE state SET value=value WHERE key='auth.sessionIdleDays' RETURNING key",
            )
          );
        }
        assertEquals(fault.attempts(), 2);
        assertEquals(
          await fault.engine.exclusive((q) => q.all('SELECT id FROM sessions')),
          [],
        );
      }
      await f.store.close();
      assertEquals(
        fault.attempts(),
        2,
        'accepted delete is not abandoned or repeated after success',
      );
      reopened = await openStore(f.dir);
      assertEquals(
        await reopened.sessions.authenticate(
          keyHash(signed.key),
          f.now(),
          0,
          60000,
          false,
        ),
        { auth: null, ended: null },
      );
      assertEquals(await reopened.sessions.list(f.admin.id), []);
    } finally {
      fault.restore();
      await reopened?.close();
      await f.close();
    }
  });
}

Deno.test('expired sign-in: permanent deletion failure attempts once per trigger, never loops or blocks successful writes and close', async () => {
  const { f, signed } = await expiredFixture(), fault = deleteFault(f.store);
  try {
    assertEquals(await f.auth.sessions.authenticate(signed.key), null);
    await fault.barrier();
    assertEquals(fault.attempts(), 1);
    await f.store.state.set('still-writable', 'yes');
    assertEquals(await f.store.state.get('still-writable'), 'yes');
    assertEquals(fault.attempts(), 2);
    for (let i = 0; i < 5; i++) {
      await f.store.ping();
      await fault.barrier();
      assertEquals(await f.auth.sessions.authenticate(signed.key), null);
    }
    assertEquals(fault.attempts(), 2);
    await f.store.close();
    await f.store.close();
    assertEquals(fault.attempts(), 3);
  } finally {
    fault.restore();
    await f.close();
  }
});

for (const cleanupSucceeds of [false, true]) {
  Deno.test(`expired sign-in: held publication cannot restore memory or delay the ended event (cleanup succeeds=${cleanupSucceeds})`, async () => {
    const { f, signed } = await expiredFixture(), fault = deleteFault(f.store);
    const captured = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const ended: unknown[] = [];
    f.auth.sessions.onSessionsEnded((event) => ended.push(event));
    const publish = fault.engine.exclusive(async (q) => {
      await q.run(
        `UPDATE sessions SET device_name='captured' WHERE id='${signed.session.id}'`,
      );
      // The strongest reload seam is test-only; it captures rows before expiry
      // and announces them after the held slot succeeds, like a stale publication.
      await reloadTableRows(fault.engine, q);
      captured.resolve();
      await release.promise;
    });
    try {
      await captured.promise;
      assertEquals(await f.auth.sessions.authenticate(signed.key), null);
      assertEquals(ended, [{
        userId: f.admin.id,
        sessionIds: [signed.session.id],
      }]);
      assertEquals(
        fault.attempts(),
        0,
        'refusal/event do not wait for the disk slot',
      );
      if (cleanupSucceeds) fault.recover();
      release.resolve();
      await publish;
      await fault.barrier();
      assertEquals(
        await f.store.sessions.authenticate(
          keyHash(signed.key),
          f.now(),
          0,
          60000,
          false,
        ),
        { auth: null, ended: null },
      );
      assertEquals(await f.store.sessions.list(f.admin.id), []);
      assertEquals(ended.length, 1);
      assert(fault.attempts() >= 1);
      fault.recover();
      await f.store.state.set('final-retry', 'yes');
      assertEquals(
        await fault.engine.exclusive((q) => q.all('SELECT id FROM sessions')),
        [],
      );
    } finally {
      release.resolve();
      await publish;
      fault.restore();
      await f.close();
    }
  });
}
