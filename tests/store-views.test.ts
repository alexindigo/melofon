// Reads past a write which holds the one slot. "Held" means that this write is
// in the slot and has not finished. Every test asserts an order, never a time.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from '@std/assert';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import {
  atomic,
  type Engine,
  onlyReads,
  openEngine,
} from '../src/store/engine.ts';
import type { Log } from '../src/logging.ts';
import { abortable } from '../src/net-address.ts';
import { withinRunningTime } from './helpers/http.ts';

interface Fixture {
  dir: string;
  engine: Engine;
  /** The events which were logged. */
  logged: string[];
  /** How often the slot was taken. */
  slots: () => number;
  put(value: number): Promise<void>;
  /** Through `read`, as a caller does. */
  get(): Promise<number>;
  /** Takes the slot, writes this value and waits before the COMMIT. */
  hold(value: number): Promise<{ release(): Promise<void> }>;
  /** Takes the slot and does nothing in it. */
  occupy(): () => Promise<void>;
  /** Asks once and does not leave until it is let go. */
  stay(): Promise<{ first: number; leave(): Promise<number> }>;
  walSize(): number;
  /** Told whenever the engine has asked for that, before it goes on. */
  onWalSize?: (size: number) => Promise<unknown> | void;
}

/** Only for a failure: then it says what never came. */
async function arrival<T>(what: string, work: Promise<T>): Promise<T> {
  try {
    return await withinRunningTime(
      60_000,
      (signal) => abortable(work, signal),
    );
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'TimeoutError')) {
      throw error;
    }
    throw new Error(`Waited in vain: ${what}`, { cause: error });
  }
}

async function views(test: (f: Fixture) => Promise<void>, walLimit?: string) {
  const dir = await Deno.makeTempDir({ prefix: 'store-views-' });
  const logged: string[] = [];
  const log = { event: (id: string) => logged.push(id) } as unknown as Log;
  const engine = await openEngine(dir, { log });
  let slots = 0;
  // Let go at the end, so that a failed test still closes its database.
  const waiting: (() => void)[] = [];
  const gate = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    waiting.push(resolve);
    return { promise, resolve };
  };
  const { exclusive } = engine;
  engine.exclusive = (fn) => (slots++, exclusive(fn));
  const write = (value: number) =>
    `UPDATE number SET value = ${value} WHERE id = 1`;
  const f: Fixture = {
    dir,
    engine,
    logged,
    slots: () => slots,
    put: (value) => engine.exclusive((q) => q.run(write(value))),
    get: () => engine.read(current),
    async hold(value) {
      const held = Promise.withResolvers<void>();
      const go = gate();
      const written = atomic(engine, async (q) => {
        await q.run(write(value));
        held.resolve();
        await go.promise;
      });
      await held.promise;
      return {
        release() {
          go.resolve();
          return written;
        },
      };
    },
    occupy() {
      const go = gate();
      const slot = engine.exclusive(() => go.promise);
      return () => (go.resolve(), slot);
    },
    async stay() {
      const inside = Promise.withResolvers<number>();
      const go = gate();
      const done = engine.read(async (q) => {
        inside.resolve(await current(q));
        await go.promise;
        return await current(q);
      });
      return {
        first: await inside.promise,
        leave: () => (go.resolve(), done),
      };
    },
    walSize() {
      try {
        return Deno.statSync(`${dir}/melofon.duckdb.wal`).size;
      } catch {
        return 0;
      }
    },
  };
  const { stat } = Deno;
  Deno.stat = async (path) => {
    const info = await stat(path);
    if (String(path).endsWith('.wal')) await f.onWalSize?.(info.size);
    return info;
  };
  try {
    await engine.exclusive(async (q) => {
      await q.run('CREATE TABLE number (id INTEGER PRIMARY KEY, value BIGINT)');
      await q.run('INSERT INTO number VALUES (1, 0)');
      await q.run('CREATE TABLE text (id BIGINT, value VARCHAR)');
      if (walLimit) {
        await q.run(`SET GLOBAL checkpoint_threshold = '${walLimit}'`);
      }
    });
    // The first read opens the first view.
    assertEquals(await f.get(), 0);
    await test(f);
  } finally {
    for (const go of waiting) go();
    engine.exclusive = exclusive;
    await engine.close();
    Deno.stat = stat;
    await Deno.remove(dir, { recursive: true });
  }
}
const current = async (q: Parameters<Parameters<Engine['read']>[0]>[0]) =>
  (await q.all<{ value: number }>('SELECT value FROM number'))[0].value;

Deno.test('views: a statement only reads if its text says so', () => {
  for (
    const sql of [
      'SELECT 1',
      '\n  select * FROM number',
      'WITH n AS (SELECT 1) SELECT * FROM n',
      "WITH n AS (SELECT 1) SELECT * FROM n WHERE action = 'delete'",
      "WITH n AS (SELECT 1) SELECT * FROM n WHERE a = 'insert into'",
      "WITH n AS (SELECT 1) SELECT 'it''s', 'don''t delete from it'",
      'WITH n AS (SELECT 1) SELECT 1 AS "delete from ""x"" y"',
      `WITH n AS (SELECT '"', 'update x set', '"') SELECT 1`,
    ]
  ) assert(onlyReads(sql), sql);
  for (
    const sql of [
      '',
      'COMMIT',
      'UPDATE number SET value = 1',
      '/* SELECT */ DELETE FROM number',
      'WITH n AS (SELECT 1) INSERT INTO number SELECT * FROM n',
      'WITH n AS (SELECT 1) UPDATE number AS x SET value = 1',
      'with n AS (SELECT 1) delete\n from number',
      "WITH n AS (SELECT 'it''s') DELETE FROM number WHERE a = 'it''s'",
      `WITH n AS (SELECT '"') INSERT INTO number SELECT '"'`,
      'WITH n AS (SELECT 1) UPDATE "my number" AS "x" SET value = 1',
    ]
  ) assert(!onlyReads(sql), sql);
});

Deno.test('views: a read is answered past a held write, with the last committed state', () =>
  views(async (f) => {
    await f.put(1);
    const write = await f.hold(2);
    const taken = f.slots();
    assertEquals(
      await Promise.all(Array.from({ length: 20 }, f.get)),
      Array(20).fill(1),
    );
    assertEquals(
      await f.engine.read((q) => q.rawAll('SELECT value FROM number')),
      [{ value: 1n }],
    );
    assertEquals(f.slots(), taken);
    await write.release();
    assertEquals(await f.get(), 2);
  }));

Deno.test('views: a read takes the slot while that is free', () =>
  views(async (f) => {
    const taken = f.slots();
    assertEquals(await f.get(), 0);
    assertEquals(f.slots(), taken + 1);
  }));

Deno.test('views: no read overtakes another one, with or without a write behind them', () =>
  views(async (f) => {
    for (const isWritten of [false, true]) {
      const order: string[] = [];
      const first = await f.stay();
      const write = isWritten ? f.put(1) : undefined;
      const second = f.get().then(() => order.push('second'));
      const third = f.get().then(() => order.push('third'));
      await new Promise((done) => setTimeout(done, 20));
      assertEquals(order, []);
      order.push('first');
      await first.leave();
      await Promise.all([second, third, write]);
      assertEquals(order, ['first', 'second', 'third']);
    }
  }));

/** Proved with 5,000. */
const ROUNDS = 300;

Deno.test('views: whoever has written finds it, also past the next held write', () =>
  views(async (f) => {
    let going = true, answers = 0, early = 0, written = 0;
    // They start whenever they like, and never see less than was written then.
    const readers = Array.from({ length: 3 }, async () => {
      while (going) {
        const known = written;
        if (await f.get() < known) early++;
        answers++;
        await new Promise((done) => setTimeout(done, 0));
      }
    });
    const wrong: unknown[] = [];
    for (let value = 1; value <= ROUNDS; value++) {
      let announced: Promise<number> | undefined;
      await f.engine.exclusive(async (q) => {
        await q.run(`UPDATE number SET value = ${value} WHERE id = 1`);
        q.afterCommit(() => announced = f.get());
      });
      written = value;
      // The slot is taken again before anybody has asked.
      const free = f.occupy();
      const seen = await Promise.all([announced, f.get()]);
      if (seen.some((n) => n !== value)) wrong.push([value, seen]);
      await free();
    }
    going = false;
    await Promise.all(readers);
    assertEquals(wrong, []);
    assertEquals(early, 0);
    assert(answers > 0);
    assertEquals(f.logged, []);
  }));

Deno.test('views: a write which was rolled back is never seen', () =>
  views(async (f) => {
    await f.put(1);
    const inside = Promise.withResolvers<void>();
    const fail = Promise.withResolvers<void>();
    const written = assertRejects(
      () =>
        atomic(f.engine, async (q) => {
          await q.run('UPDATE number SET value = 2');
          inside.resolve();
          await fail.promise;
          throw new Error('changed my mind');
        }),
      Error,
      'changed my mind',
    );
    await inside.promise;
    const seen = await Promise.all([1, 2].map(f.get));
    fail.resolve();
    await written;
    const free = f.occupy();
    seen.push(await f.get());
    await free();
    assertEquals(seen, [1, 1, 1]);
  }));

Deno.test('views: a write before a failure is seen, though its caller hears of the failure', () =>
  views(async (f) => {
    await assertRejects(
      () =>
        f.engine.exclusive(async (q) => {
          await q.run('UPDATE number SET value = 7');
          throw new Error('later');
        }),
      Error,
      'later',
    );
    const write = await f.hold(8);
    assertEquals(await f.get(), 7);
    await write.release();
  }));

Deno.test('views: a read cannot write, whichever way it goes', () =>
  views(async (f) => {
    // @ts-expect-error A read has no `run`.
    const run = () => f.engine.read((q) => q.run('DELETE FROM number'));
    await assertRejects(run, TypeError);
    const change = () =>
      f.engine.read((q) => q.all('UPDATE number SET value = 9'));
    await assertRejects(change, Error, 'A read cannot write');
    const write = await f.hold(1);
    const refused = assertRejects(change, Error, 'A read cannot write');
    // What the text does not tell is refused by the database.
    const hidden = assertRejects(
      () => f.engine.read((q) => q.all('/* */ DELETE FROM number RETURNING *')),
      Error,
    );
    await write.release();
    await Promise.all([refused, hidden]);
    assertEquals(await f.get(), 1);
  }));

Deno.test('views: neither way allows another store operation inside a read, or a query after it', () =>
  views(async (f) => {
    const nested = () => f.engine.read(() => f.get());
    const late = async () => {
      const q = await f.engine.read((q) => Promise.resolve(q));
      return await q.all('SELECT 1');
    };
    for (const work of [nested, late]) await assertRejects(work, Error);
    const write = await f.hold(1);
    await assertRejects(nested, Error, 'inside an exclusive slot');
    await assertRejects(late, Error, 'outside its exclusive slot');
    await assertRejects(
      () =>
        f.engine.read(async () => {
          await f.engine.exclusive(() => Promise.resolve());
        }),
      Error,
      'inside an exclusive slot',
    );
    await write.release();
    await f.engine.exclusive(async () => {
      await assertRejects(f.get, Error, 'inside an exclusive slot');
    });
  }));

Deno.test('views: a reader who stays delays no write, and nobody else sees its old state', () =>
  views(async (f) => {
    const first = await f.hold(1);
    const old = await f.stay();
    assertEquals(old.first, 0);
    await first.release();
    for (const value of [2, 3, 4]) await f.put(value);
    const write = await f.hold(5);
    assertEquals(await f.get(), 4);
    assertEquals(await old.leave(), 0, 'its own view did not change');
    await write.release();
    assertEquals(await f.get(), 5);
  }));

Deno.test('views: while every connection has a reader who stays, writes go on and reads take the slot', () =>
  views(async (f) => {
    const connect = DuckDBInstance.prototype.connect;
    let opened = 0;
    DuckDBInstance.prototype.connect = function () {
      opened++;
      return connect.call(this);
    };
    try {
      const staying = [];
      for (const value of [1, 2, 3]) {
        const write = await f.hold(value);
        staying.push(await f.stay());
        await write.release();
      }
      assertEquals(staying.map((r) => r.first), [0, 1, 2]);
      await f.put(4);
      assertEquals(opened, 2, 'three in all');
      const write = await f.hold(5);
      let answered = false;
      const waiting = f.get().then((value) => (answered = true, value));
      await new Promise((done) => setTimeout(done, 20));
      assertEquals(answered, false);
      await write.release();
      assertEquals(await waiting, 5);
      // One of them leaves. With the next write there is a view again.
      await staying[1].leave();
      await f.put(6);
      const next = await f.hold(7);
      assertEquals(await f.get(), 6);
      await next.release();
      await Promise.all(staying.map((r) => r.leave()));
      assertEquals(opened, 2);
    } finally {
      DuckDBInstance.prototype.connect = connect;
    }
  }));

Deno.test('views: the connection of a reader who has just left carries the next view', async () => {
  const { run } = DuckDBConnection.prototype;
  // The engine takes this method when it opens a connection.
  DuckDBConnection.prototype.run = async function (...args) {
    if (args[0] === 'ROLLBACK') {
      await new Promise((done) => setTimeout(done, 50));
    }
    return await run.apply(this, args);
  };
  try {
    await views(async (f) => {
      const staying = [];
      for (const value of [1, 2, 3]) {
        const write = await f.hold(value);
        staying.push(await f.stay());
        await write.release();
      }
      await staying[1].leave();
      await f.put(4);
      const write = await f.hold(5);
      let answer: number | undefined;
      const asked = f.get().then((value) => answer = value);
      await new Promise((done) => setTimeout(done, 200));
      assertEquals(answer, 4);
      await write.release();
      await asked;
    });
  } finally {
    DuckDBConnection.prototype.run = run;
  }
});

/** DuckDB's own limit, 16 MiB. */
const LIMIT = 16 * 1024 * 1024;
/** DuckDB's `1MB`, as a limit which two writes pass. */
const MEGABYTE = 1e6;
/** Puts about a megabyte into the WAL, always in place of the last one. */
const megabyte = (engine: Engine, n: number) =>
  atomic(engine, async (q) => {
    await q.run('DELETE FROM text');
    await q.run(
      `INSERT INTO text SELECT i, md5((i * ${n})::VARCHAR) || repeat('x', 968)
      FROM range(1000) t(i)`,
    );
  });

/** Settles once the checkpoint waits for the readers in old views. Ask before
 * the WAL has twice the limit: the write which takes it there asks for its size
 * first, then the checkpoint does, and waits at once. */
function checkpointWaits(f: Fixture): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  let asked = 0;
  f.onWalSize = (size) => {
    if (size > 2 * MEGABYTE && ++asked === 2) setTimeout(resolve, 0);
  };
  return arrival('the checkpoint waits for the old readers', promise);
}

Deno.test('views: with a view always open the WAL and the file keep their size', () =>
  views(async (f) => {
    let largest = 0;
    for (let n = 1; n <= 100; n++) {
      // Rows which are replaced, as those of a queue.
      await atomic(f.engine, async (q) => {
        await q.run('DELETE FROM text');
        await q.run(
          `INSERT INTO text SELECT i, md5((i * ${n})::VARCHAR) FROM range(300) t(i)`,
        );
      });
      // Also a change which DuckDB keeps for older views.
      await f.put(n);
      largest = Math.max(largest, f.walSize());
    }
    assert(largest > 50e3, 'the WAL was used');
    assert(largest < 300e3, `the WAL grew to ${largest}`);
    const { size } = await Deno.stat(`${f.dir}/melofon.duckdb`);
    assert(size < 10e6, `the file grew to ${size}`);
    // DuckDB's own checkpoints beside a view would not give space back. That
    // takes thousands of writes to show, so ask whether they are off.
    const [{ own }] = await f.engine.exclusive((q) =>
      q.all<{ own: number }>(
        `SELECT parse_formatted_bytes(current_setting('checkpoint_threshold'))
          ::DOUBLE AS own`,
      )
    );
    assert(own > 1e11, `DuckDB checkpoints from ${own} bytes on`);
    assertEquals(f.logged, []);
  }, '100KB'));

Deno.test('views: the WAL waits for a reader in an old view, and no longer', () =>
  views(async (f) => {
    const write = await f.hold(1);
    const old = await f.stay();
    await write.release();
    for (let n = 1; n <= 20; n++) await megabyte(f.engine, n);
    assert(f.walSize() > LIMIT);
    await old.leave();
    await f.put(2);
    // The checkpoint has a turn of its own.
    await f.engine.ping();
    assert(f.walSize() < LIMIT / 2);
    assertEquals(f.logged, [], 'waiting is no failure');
  }));

Deno.test('views: from twice the limit on writes wait for the readers in old views, and reads go on', () =>
  views(async (f) => {
    const write = await f.hold(1);
    const old = await f.stay();
    await write.release();
    // Up to there every write goes on, and the WAL grows.
    await megabyte(f.engine, 1);
    await f.put(2);
    await f.put(3);
    assert(f.walSize() > MEGABYTE);
    const waits = checkpointWaits(f);
    while (f.walSize() <= 2 * MEGABYTE) await megabyte(f.engine, 2);
    const order: string[] = [];
    const late = f.put(4).then(() => order.push('write'));
    for (let n = 0; n < 5; n++) assertEquals(await f.get(), 3);
    order.push('reads');
    await waits;
    order.push('old reader leaves');
    assertEquals([old.first, await old.leave()], [0, 0]);
    await late;
    assertEquals(order, ['reads', 'old reader leaves', 'write']);
    assert(f.walSize() < MEGABYTE / 2, `the WAL has ${f.walSize()}`);
    assertEquals(await f.get(), 4);
    assertEquals(f.logged, []);
  }, '1MB'));

Deno.test('views: a checkpoint which waits opens a view once the first old reader has left', () =>
  views(async (f) => {
    // Each of them has another view, and no connection is left for a new one.
    const old = [];
    for (let n = 1; n <= 3; n++) {
      const write = await f.hold(n);
      old.push(await f.stay());
      await write.release();
    }
    const waits = checkpointWaits(f);
    while (f.walSize() <= 2 * MEGABYTE) await megabyte(f.engine, 1);
    const order: string[] = [];
    const late = f.put(4).then(() => order.push('write'));
    await waits;
    const read = f.get().then((value) => order.push(`read ${value}`));
    // Too short, this would only prove less.
    await new Promise((done) => setTimeout(done, 50));
    assertEquals(order, []);
    await old[1].leave();
    await read;
    order.push('the others leave');
    await Promise.all([old[0].leave(), old[2].leave()]);
    await late;
    assertEquals(order, ['read 3', 'the others leave', 'write']);
    assert(f.walSize() < MEGABYTE / 2, `the WAL has ${f.walSize()}`);
    assertEquals(f.logged, []);
  }, '1MB'));

for (const isWaiting of [true, false]) {
  const when = isWaiting ? 'while it waits for them' : 'before it looks';
  Deno.test(`views: a checkpoint has a view before it waits for the disk, if the last old readers leave together ${when}`, async () => {
    const { run } = DuckDBConnection.prototype;
    const leave = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const disk = Promise.withResolvers<void>();
    let isStuck = false;
    // The engine takes this method when it opens a connection.
    DuckDBConnection.prototype.run = async function (...args) {
      if (isStuck && args[0] === 'CHECKPOINT') {
        entered.resolve();
        await disk.promise;
      }
      return await run.apply(this, args);
    };
    try {
      await views(async (f) => {
        try {
          // Each has another view, and no connection is left for a new one.
          const old: Promise<void>[] = [];
          for (let n = 1; n <= 3; n++) {
            const write = await f.hold(n);
            const inside = Promise.withResolvers<void>();
            old.push(f.engine.read(async (q) => {
              await current(q);
              inside.resolve();
              await leave.promise;
            }));
            await inside.promise;
            await write.release();
          }
          isStuck = true;
          let early: Promise<number> | undefined;
          if (isWaiting) {
            const waits = checkpointWaits(f);
            while (f.walSize() <= 2 * MEGABYTE) await megabyte(f.engine, 1);
            await waits;
            early = f.get();
          } else {
            // The write has found no connection, and its checkpoint is next.
            f.onWalSize = async (size) => {
              if (size <= MEGABYTE) return;
              leave.resolve();
              await Promise.all(old);
            };
            while (f.walSize() <= MEGABYTE) await megabyte(f.engine, 1);
          }
          leave.resolve();
          await Promise.all(old);
          await arrival('the checkpoint is at the disk', entered.promise);
          assertEquals(
            await arrival('a read is answered past the disk', f.get()),
            3,
          );
          if (early) {
            const answer = arrival('so is one which was asked before', early);
            assertEquals(await answer, 3);
          }
          assertEquals(f.logged, []);
        } finally {
          leave.resolve();
          disk.resolve();
        }
      }, '1MB');
    } finally {
      DuckDBConnection.prototype.run = run;
    }
  });
}

/** Rejects while `fails` says so. The engine takes these methods when it opens
 * a connection, so this has to come first. */
async function faulty(
  fails: (sql: string) => boolean,
  test: () => Promise<void>,
) {
  const { run, runAndReadAll } = DuckDBConnection.prototype;
  const failing = () => Promise.reject(new Error('fixture fault'));
  DuckDBConnection.prototype.run = function (...args) {
    return fails(args[0]) ? failing() : run.apply(this, args);
  };
  DuckDBConnection.prototype.runAndReadAll = function (...args) {
    return fails(args[0]) ? failing() : runAndReadAll.apply(this, args);
  };
  try {
    await test();
  } finally {
    Object.assign(DuckDBConnection.prototype, { run, runAndReadAll });
  }
}

Deno.test('views: a checkpoint which fails fails no write, and the next one makes up for it', async () => {
  let broken = false, tried = 0;
  await faulty(
    (sql) => broken && sql === 'CHECKPOINT' && ++tried > 0,
    () =>
      views(async (f) => {
        broken = true;
        for (let n = 1; n <= 20; n++) await megabyte(f.engine, n);
        await f.engine.ping();
        assert(tried > 0);
        assertEquals([...new Set(f.logged)], ['database_checkpoint_failed']);
        broken = false;
        await f.put(3);
        await f.engine.ping();
        assert(f.walSize() < LIMIT / 2);
        assertEquals(await f.get(), 3);
      }),
  );
});

Deno.test('views: without a view everything answers through the slot, and it is logged once', async () => {
  let broken = true;
  await faulty(
    (sql) => broken && sql.includes('READ ONLY'),
    () =>
      views(async (f) => {
        // Neither does this stop the start of the server.
        await f.engine.openViews();
        assertEquals(f.logged, ['database_view_failed']);
        const write = await f.hold(1);
        const waiting = f.get();
        await write.release();
        assertEquals(await waiting, 1);
        assertEquals(f.logged, ['database_view_failed']);
        broken = false;
        await f.put(2);
        const next = await f.hold(3);
        assertEquals(await f.get(), 2);
        await next.release();
      }),
  );
});

Deno.test('views: a view which breaks sends its readers to the slot', async () => {
  let broken = false;
  await faulty(
    (sql) => broken && sql.includes('number'),
    () =>
      views(async (f) => {
        await f.put(1);
        const free = f.occupy();
        broken = true;
        const answers = Promise.all([
          ...[1, 2].map(f.get),
          // Also one which would not tell.
          f.engine.read((q) => current(q).catch(() => -1)),
        ]);
        const failed = Promise.withResolvers<void>();
        const wait = setInterval(() => {
          if (f.logged.length) failed.resolve();
        }, 5);
        await failed.promise;
        clearInterval(wait);
        broken = false;
        await free();
        assertEquals(await answers, [1, 1, 1]);
        assertEquals(new Set(f.logged), new Set(['database_view_failed']));
        await f.put(2);
        const write = await f.hold(3);
        assertEquals(await f.get(), 2);
        await write.release();
      }),
  );
});

Deno.test('views: what a reader itself throws is no fault of its view', () =>
  views(async (f) => {
    const write = await f.hold(1);
    await assertRejects(
      () =>
        f.engine.read(async (q) => {
          await current(q);
          throw new Error('not found');
        }),
      Error,
      'not found',
    );
    assertEquals(await f.get(), 0);
    assertEquals(f.logged, []);
    await write.release();
  }));

Deno.test('views: closing refuses new readers and waits for those inside, in every connection', () =>
  views(async (f) => {
    const staying = [];
    for (const value of [1, 2, 3]) {
      const write = await f.hold(value);
      staying.push(await f.stay());
      await write.release();
    }
    let closed = false;
    const closing = f.engine.close().then(() => closed = true);
    await assertRejects(f.get, Error, 'Store is closed');
    const left = [];
    for (const r of staying) {
      assertEquals(closed, false);
      left.push(await r.leave());
    }
    await closing;
    assertEquals(left, [0, 1, 2]);
  }));

Deno.test('views: a reader who was let in before the close still gets its answer from the slot', async () => {
  let broken = false;
  await faulty(
    (sql) => broken && sql.includes('number'),
    () =>
      views(async (f) => {
        const free = f.occupy();
        broken = true;
        const answer = f.get();
        const closing = f.engine.close();
        while (!f.logged.length) {
          await new Promise((done) => setTimeout(done, 5));
        }
        broken = false;
        await free();
        assertEquals(await answer, 0);
        await closing;
      }),
  );
});

Deno.test('views: their queries are in the debug log', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'store-views-' });
  const seen: string[] = [];
  const log = {
    event: (id: string, facts: { sql?: string }) =>
      seen.push(`${id} ${facts.sql ?? ''}`),
  } as unknown as Log;
  const engine = await openEngine(dir, { log, debugLogQueries: true });
  try {
    await engine.read((q) => q.all('SELECT 1 AS calm'));
    const held = Promise.withResolvers<void>();
    const slot = engine.exclusive(() => held.promise);
    await engine.read((q) => q.all('SELECT 2 AS past'));
    held.resolve();
    await slot;
    assertStringIncludes(seen.join('\n'), 'db_begin SELECT 2 AS past');
  } finally {
    await engine.close();
    await Deno.remove(dir, { recursive: true });
  }
});
