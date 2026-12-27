import { assert, assertEquals, assertRejects } from '@std/assert';
import { createClientQueueStore } from '../src/store/clientqueue.ts';
import { domainFixture } from './helpers/store.ts';
import { atomic } from '../src/store/engine.ts';

Deno.test('store.clientQueue.get returns plain arrays, index and position defaults', async () => {
  const t = await domainFixture(createClientQueueStore);
  try {
    assertEquals(await t.domain.get('alice'), null);
    await t.run("INSERT INTO files (id, path) VALUES ('song''', '/quoted')");
    await t.domain.save('alice', { trackIds: ['song', "song'", 'song'] });
    const row = await t.domain.get('alice');
    assert(row);
    assertEquals(row.trackIds, ['song', "song'", 'song']);
    assertEquals([row.currentIndex, row.positionMs, row.changedBy], [
      0,
      0,
      null,
    ]);
    assert(Number.isFinite(row.changedAtMs));
    assertEquals(await t.domain.get('bob'), null);
    await assertRejects(() => t.domain.get('unknown'), Error, 'unknown user');
  } finally {
    await t.close();
  }
});

Deno.test('store.clientQueue.save replaces atomically and retains the previous queue on failure', async () => {
  const t = await domainFixture(createClientQueueStore);
  try {
    await t.domain.save('alice', {
      trackIds: ['song'],
      currentIndex: 0,
      positionMs: 12.9,
      changedBy: "phone'",
    });
    const before = await t.domain.get('alice');
    assertEquals(before?.positionMs, 12);
    t.failCommit();
    await assertRejects(
      () => t.domain.save('alice', { trackIds: [] }),
      Error,
      'injected',
    );
    assertEquals(await t.domain.get('alice'), before);
    await t.domain.save('alice', { trackIds: [] });
    assertEquals(await t.domain.get('alice'), null);
  } finally {
    await t.close();
  }
});

Deno.test('saved queue hidden duplicates follow their anchor without shifting the selected occurrence', async () => {
  const t = await domainFixture(createClientQueueStore);
  try {
    await t.domain.save('alice', {
      trackIds: ['song', 'hidden', 'song', 'hidden', 'song'],
      currentIndex: 4,
      positionMs: 40,
    });
    await t.domain.save('alice', {
      trackIds: ['song', 'song'],
      currentIndex: 1,
      positionMs: 90,
    });
    await t.run("INSERT INTO files (id, path) VALUES ('hidden', '/hidden')");
    const queue = await t.domain.get('alice');
    assertEquals(queue?.trackIds, ['song', 'hidden', 'song', 'hidden']);
    assertEquals([queue?.currentIndex, queue?.positionMs], [2, 90]);
  } finally {
    await t.close();
  }
});

Deno.test('a wholly hidden saved queue and its place survive an empty read-save cycle', async () => {
  const t = await domainFixture(createClientQueueStore);
  try {
    await t.domain.save('alice', {
      trackIds: ['hidden'],
      currentIndex: 0,
      positionMs: 70,
    });
    assertEquals(await t.domain.get('alice'), null);
    await t.domain.save('alice', { trackIds: [] });
    await t.run("INSERT INTO files (id, path) VALUES ('hidden', '/hidden')");
    assertEquals((await t.domain.get('alice'))?.positionMs, 70);
  } finally {
    await t.close();
  }
});

Deno.test('saved visibility versions and owner notifications publish only after commit', async () => {
  const t = await domainFixture((engine) => {
    const queue = createClientQueueStore(engine);
    return {
      queue,
      publish: (sql: string) =>
        atomic(engine, (q) => queue.trackVisibilityIn(q, () => q.run(sql))),
    };
  });
  const owners: string[] = [];
  const unsubscribe = t.domain.queue.onVisibilityChanged((id) =>
    owners.push(id)
  );
  try {
    await t.domain.queue.save('alice', { trackIds: ['song'] });
    await t.domain.queue.save('bob', { trackIds: ['other'] });
    const before = await t.domain.queue.getByUserId('u');
    await t.domain.publish(
      "UPDATE files SET title = 'Changed' WHERE id = 'song'",
    );
    assertEquals(
      (await t.domain.queue.getByUserId('u')).version,
      before.version,
    );
    assertEquals(owners, []);
    t.failCommit();
    await assertRejects(
      () => t.domain.publish("DELETE FROM files WHERE id = 'song'"),
      Error,
      'injected',
    );
    assertEquals(await t.domain.queue.getByUserId('u'), before);
    assertEquals(owners, []);
    await t.domain.publish("DELETE FROM files WHERE id = 'song'");
    assertEquals(await t.domain.queue.getByUserId('u'), {
      queue: null,
      version: before.version + 1,
    });
    assertEquals(owners, ['u']);
    assertEquals((await t.domain.queue.getByUserId('v')).version, 1);
    await t.domain.publish(
      "INSERT INTO files (id, path) VALUES ('song', '/song')",
    );
    assertEquals(
      (await t.domain.queue.getByUserId('u')).version,
      before.version + 2,
    );
    assertEquals(owners, ['u', 'u']);
  } finally {
    unsubscribe();
    await t.close();
  }
});
