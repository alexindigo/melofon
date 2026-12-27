import { assert, assertEquals } from '@std/assert';
import { situations, storedSongs, until } from './helpers/stored-songs.ts';

Deno.test('native saved-queue timestamps identify saves, not catalog visibility changes', async () => {
  await using f = await storedSongs();
  const { a, hidden, b } = f.id;
  const saved = await f.s.api('PUT', '/me/queue', {
    songIds: [a, hidden, b],
    currentIndex: 1,
    positionMs: 700,
  });
  await f.hide('away for one scan');
  const absent = await f.s.api('GET', '/me/queue');
  assertEquals(absent.version, saved.version + 1);
  assertEquals(absent.queue.updatedAtMs, saved.queue.updatedAtMs);
  assertEquals(absent.queue.positionAtMs, saved.queue.positionAtMs);
  assertEquals(absent.queue.songIds, [a, b]);
  const stale = await f.s.raw('PUT', '/me/queue', {
    songIds: [a, b],
    expectedVersion: saved.version,
  });
  assertEquals(stale.status, 409);
  await f.restore('away for one scan');
  const visible = await f.s.api('GET', '/me/queue');
  assertEquals(visible.version, absent.version + 1);
  assertEquals(visible.queue.updatedAtMs, saved.queue.updatedAtMs);
  assertEquals(visible.queue.positionAtMs, saved.queue.positionAtMs);
  assertEquals(visible.queue.songIds, [a, hidden, b]);
  const changed = await f.s.api('PUT', '/me/queue', {
    songIds: [a, hidden, b],
    currentIndex: 2,
    positionMs: 900,
    expectedVersion: visible.version,
  });
  assert(changed.queue.updatedAtMs > visible.queue.updatedAtMs);
  assertEquals(changed.version, visible.version + 1);
});

Deno.test('native reordered save selects the submitted fallback, not the hidden place in the old order', async () => {
  await using f = await storedSongs();
  const { a, hidden, b } = f.id;
  await f.s.api('PUT', '/me/queue', {
    songIds: [a, hidden, b],
    currentIndex: 1,
    positionMs: 700,
  });
  await f.hide('away for one scan');
  const before = await f.s.api('GET', '/me/queue');
  assertEquals([before.queue.currentIndex, before.queue.positionMs], [1, 0]);
  const saved = await f.s.api('PUT', '/me/queue', {
    songIds: [b, a],
    currentIndex: 0,
    positionMs: 0,
    expectedVersion: before.version,
  });
  assertEquals(saved.queue.songIds, [b, a]);
  assertEquals([saved.queue.currentIndex, saved.queue.positionMs], [0, 0]);
  await f.restore('away for one scan');
  const restored = await f.s.api('GET', '/me/queue');
  assertEquals(restored.queue.songIds, [b, a, hidden]);
  assertEquals([restored.queue.currentIndex, restored.queue.positionMs], [
    0,
    0,
  ]);
});

for (const situation of situations) {
  Deno.test(`saved queues keep withheld occurrences: ${situation}`, async (t) => {
    await using f = await storedSongs();
    const { a, hidden, b } = f.id;
    const all = [a, hidden, b, a];
    const original = await f.s.api('PUT', '/me/queue', {
      songIds: all,
      currentIndex: 3,
      positionMs: 500,
    });
    await f.s.rest('bob', 'savePlayQueueByIndex', [
      ...all.map((id) => ['id', id]),
      ['currentIndex', '1'],
      ['position', '700'],
    ]);
    await f.hide(situation);
    const before = await f.s.api('GET', '/me/queue');
    await t.step('disappearance changes the version', () => {
      assertEquals(
        before.version,
        original.version + (situation === 'library unavailable' ? 0 : 1),
      );
    });
    const visible = situation === 'library unavailable' ? all : [a, b, a];
    assertEquals(before.queue.songIds, visible);
    // Reorder duplicate occurrences and keep the selected second a.
    await f.s.api('PUT', '/me/queue', {
      songIds: [...visible].reverse(),
      currentIndex: 0,
      positionMs: 900,
      expectedVersion: before.version,
    });
    const pq = (await f.s.rest('bob', 'getPlayQueueByIndex')).playQueueByIndex;
    await f.s.rest('bob', 'savePlayQueueByIndex', [
      ...pq.entry.map((entry: { id: string }) => ['id', entry.id]),
      ['currentIndex', String(pq.currentIndex)],
      ['position', String(pq.position)],
    ]);
    const afterSave = await f.s.api('GET', '/me/queue');
    const observers = await Promise.all(
      ['admin', 'bob', 'other'].map((u) => f.s.observe(u)),
    );
    try {
      await f.restore(situation);
      // A committed library event is the ordering barrier for queue visibility.
      await until(() =>
        observers.every((o) =>
          o.frames.some((frame) => frame.events?.libraries)
        )
      );
      const restored = await f.s.api('GET', '/me/queue');
      await t.step(
        'native save preserves hidden order and the visible selected occurrence',
        () => {
          assertEquals(
            restored.queue.songIds,
            situation === 'library unavailable'
              ? [...all].reverse()
              : [a, hidden, b, a],
          );
          assertEquals(
            [restored.queue.currentIndex, restored.queue.positionMs],
            [0, 900],
          );
        },
      );
      await t.step(
        'hidden current and its position return through both OpenSubsonic projections',
        async () => {
          const indexed =
            (await f.s.rest('bob', 'getPlayQueueByIndex')).playQueueByIndex;
          const legacy = (await f.s.rest('bob', 'getPlayQueue')).playQueue;
          assertEquals(
            indexed.entry.map((entry: { id: string }) => entry.id),
            all,
          );
          assertEquals(
            [indexed.currentIndex, indexed.position, legacy.current],
            [1, 700, hidden],
          );
        },
      );
      await t.step(
        'appearance invalidates only the owners and rejects stale native writes',
        async () => {
          const changed = situation !== 'library unavailable';
          assertEquals(restored.version, afterSave.version + (changed ? 1 : 0));
          for (const [index, observer] of observers.entries()) {
            assertEquals(
              observer.frames.some((frame) => frame.events?.['saved-queue']),
              changed && index < 2,
            );
          }
          if (changed) {
            assertEquals(
              (await f.s.raw('PUT', '/me/queue', {
                songIds: afterSave.queue.songIds,
                expectedVersion: afterSave.version,
              })).status,
              409,
            );
          }
        },
      );
    } finally {
      for (const observer of observers) await observer.close();
    }
    // Clear and unrelated replacement explicitly give up hidden songs.
    await f.hide('away for one scan');
    await f.s.api('PUT', '/me/queue', { songIds: [] });
    await f.s.rest('bob', 'savePlayQueue', [['id', f.id.new], [
      'current',
      f.id.new,
    ]]);
    await f.restore('away for one scan');
    assertEquals((await f.s.api('GET', '/me/queue')).queue, null);
    const replacement = (await f.s.rest('bob', 'getPlayQueue')).playQueue;
    assertEquals(replacement.entry.map((entry: { id: string }) => entry.id), [
      f.id.new,
    ]);
    assert(replacement.current === f.id.new);
  });
}
