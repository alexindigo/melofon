import { assertEquals, assertRejects } from '@std/assert';
import { engineForTesting } from '../src/store/engine.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { DuckDBConnection } from '@duckdb/node-api';

async function fixture() {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-state-snapshot-' });
  const store = await openStore(dir);
  await store.users.createFirstAdmin({
    id: 'admin',
    username: 'admin',
    passwordEnc: 'fixture',
  });
  return {
    store,
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

/** Reject any attempted read slot instead of making a timing assertion. */
function rejectReadSlots(store: Store) {
  const engine = engineForTesting(store);
  const original = engine.exclusive;
  engine.exclusive = () =>
    Promise.reject(new Error('Snapshot read entered the database lane'));
  return () => engine.exclusive = original;
}

function holdCommit(store: Store) {
  const engine = engineForTesting(store);
  const original = engine.exclusive;
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  engine.exclusive = (fn) =>
    original((q) =>
      fn({
        ...q,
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
    restore() {
      engine.exclusive = original;
    },
  };
}

Deno.test('settings snapshot reads never enter the database lane', async () => {
  const f = await fixture();
  let restore = () => {};
  try {
    await f.store.state.set('kept', 'value');
    restore = rejectReadSlots(f.store);
    assertEquals(await f.store.state.get('kept'), 'value');
    assertEquals(await f.store.state.getWithRevision('kept'), {
      value: 'value',
      revision: 1,
    });
    assertEquals(await f.store.state.snapshot(), [{
      key: 'kept',
      value: 'value',
      revision: 1,
      writeOnly: false,
    }]);
    assertEquals(await f.store.state.list(), { kept: 'value' });
    assertEquals(await f.store.state.userReference('absent'), null);
  } finally {
    restore();
    await f.close();
  }
});

Deno.test('settings snapshot publishes an entire batch only after its COMMIT', async () => {
  const f = await fixture();
  let save: Promise<unknown> = Promise.resolve();
  let restoreReads = () => {};
  const commit = holdCommit(f.store);
  try {
    save = f.store.state.change('admin', [
      { key: 'left', value: 'one', writeOnly: false },
      { key: 'right', value: 'two', writeOnly: true },
    ]);
    await commit.held;
    restoreReads = rejectReadSlots(f.store);
    assertEquals(await f.store.state.snapshot(), []);
    assertEquals(await f.store.state.get('left'), null);
    restoreReads();
    commit.release();
    await save;
    assertEquals(await f.store.state.snapshot(), [
      { key: 'left', value: 'one', revision: 1, writeOnly: false },
      { key: 'right', value: 'two', revision: 1, writeOnly: true },
    ]);
  } finally {
    restoreReads();
    commit.release();
    await save;
    commit.restore();
    await f.close();
  }
});

function failCommit(store: Store) {
  const engine = engineForTesting(store);
  const original = engine.exclusive;
  let armed = true;
  engine.exclusive = (fn) =>
    original((q) =>
      fn({
        ...q,
        run(sql) {
          if (armed && sql === 'COMMIT') {
            armed = false;
            return Promise.reject(new Error('Rejected snapshot commit'));
          }
          return q.run(sql);
        },
      })
    );
  return () => engine.exclusive = original;
}

async function compareSettings(store: Store) {
  const rows = await engineForTesting(store).exclusive((q) =>
    q.all<{
      key: string;
      value: string | null;
      revision: number;
      declared: boolean;
      writeOnly: boolean;
    }>(
      'SELECT key, value, revision, declared, write_only AS writeOnly FROM state ORDER BY key',
    )
  );
  assertEquals(
    await store.state.snapshot(),
    rows.map(({ declared: _declared, ...row }) => row),
  );
  for (const row of rows) {
    assertEquals(await store.state.get(row.key), row.value);
    assertEquals(await store.state.getWithRevision(row.key), {
      value: row.value,
      revision: row.revision,
    });
  }
  for (const active of [[], rows.map((row) => row.key)]) {
    assertEquals(
      await store.state.list(active),
      Object.fromEntries(
        rows.filter((row) =>
          row.value !== null && !row.writeOnly &&
          (!row.declared || active.includes(row.key))
        ).map((row) => [row.key, row.value]),
      ),
    );
  }
}

Deno.test('every settings writer keeps its snapshot equal to committed SQL', async () => {
  const f = await fixture();
  try {
    const writers: (() => Promise<unknown>)[] = [
      () => f.store.state.set('plain', 'one'),
      () => f.store.state.set('\u{10000}', 'supplementary key'),
      () => f.store.state.set('\ue000', 'BMP key'),
      () => f.store.state.set('plain', 'two', { expectedRevision: 1 }),
      () => f.store.state.seedIfUnset('seed', 'initial'),
      () => f.store.state.seedIfUnset('seed', 'ignored'),
      () => f.store.state.markDeclared('plain'),
      () => f.store.state.markDeclared('seed', true),
      () => f.store.state.markDeclared('seed', false),
      () =>
        f.store.state.markDeclared('account', false, {
          reference: 'user',
          seed: 'firstAdmin',
        }),
      () =>
        f.store.state.change('admin', [
          { key: 'plain', value: null, writeOnly: false },
          { key: 'batch', value: 'first', writeOnly: true },
        ]),
      () => f.store.state.seedIfUnset('plain', 'must-not-revive'),
    ];
    for (const write of writers) {
      await write();
      await compareSettings(f.store);
    }
    for (
      const write of [
        () => f.store.state.set('plain', 'stale', { expectedRevision: 0 }),
        () =>
          f.store.state.change('admin', [
            { key: 'batch', value: 'stale', revision: 0, writeOnly: false },
          ]),
        () =>
          f.store.state.change('admin', [
            { key: 'rolled-back-prefix', value: 'lost', writeOnly: false },
            {
              key: 'bad-reference',
              value: 'absent',
              reference: 'user',
              writeOnly: false,
            },
          ]),
      ]
    ) {
      await assertRejects(write);
      await compareSettings(f.store);
    }
    for (
      const write of [
        () => f.store.state.set('rollback-set', 'lost'),
        () => f.store.state.seedIfUnset('rollback-seed', 'lost'),
        () => f.store.state.markDeclared('plain', true),
        () =>
          f.store.state.change('admin', [
            { key: 'rollback-left', value: 'lost', writeOnly: false },
            { key: 'rollback-right', value: 'lost', writeOnly: false },
          ]),
      ]
    ) {
      const restore = failCommit(f.store);
      try {
        await assertRejects(write, Error, 'Rejected snapshot commit');
      } finally {
        restore();
      }
      await compareSettings(f.store);
    }
  } finally {
    await f.close();
  }
});

Deno.test('settings snapshot returns independent rows and reflects raw fixture writes', async () => {
  const f = await fixture();
  try {
    await f.store.state.set('kept', 'value');
    const value = await f.store.state.getWithRevision('kept');
    value.value = 'mutated';
    const rows = await f.store.state.snapshot();
    rows[0].value = 'mutated';
    assertEquals(await f.store.state.get('kept'), 'value');
    await rawSql(f.store).all(
      "UPDATE state SET value = 'raw', revision = 7 WHERE key = 'kept' RETURNING key",
    );
    assertEquals(await f.store.state.getWithRevision('kept'), {
      value: 'raw',
      revision: 7,
    });
    await rawSql(f.store).run("DELETE FROM state WHERE key = 'kept'");
    assertEquals(await f.store.state.snapshot(), []);
  } finally {
    await f.close();
  }
});

Deno.test('a settings hydration failure fails openStore and releases its database', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-state-load-' });
  const original = DuckDBConnection.prototype.runAndReadAll;
  let opened: Store | undefined;
  DuckDBConnection.prototype.runAndReadAll = function (...args) {
    if (
      args[0] ===
        'SELECT key, value, revision, declared, write_only AS writeOnly FROM state ORDER BY key'
    ) return Promise.reject(new Error('settings hydration failed'));
    return original.apply(this, args);
  };
  try {
    await assertRejects(
      async () => {
        opened = await openStore(dir);
      },
      Error,
      'settings hydration failed',
    );
  } finally {
    DuckDBConnection.prototype.runAndReadAll = original;
    await opened?.close();
  }
  try {
    const reopened = await openStore(dir);
    await reopened.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
