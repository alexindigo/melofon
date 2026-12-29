import { assertEquals } from '@std/assert';
import { createSavedQueue } from '../web/src/client/saved-queue.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

function reply(
  version: number,
  songIds: string[],
  currentIndex = 0,
  positionMs = 0,
) {
  return { version, queue: { songIds, currentIndex, positionMs } };
}

Deno.test('saved queue preserves occurrence keys across a move and never replays a conflict', async () => {
  const fixture = playbackFixture();
  const saved = createSavedQueue(fixture);
  const start = saved.start();
  fixture.take('/me/queue').reply(reply(1, ['a', 'b', 'a'], 2, 100));
  await start;
  const [first, second, playing] = saved.state.entries;
  const moved = saved.write({
    entries: [second, playing, first],
    currentIndex: 1,
    positionMs: 200,
  });
  const write = fixture.take('/me/queue', 'PUT');
  assertEquals(write.options.body, {
    expectedVersion: 1,
    songIds: ['b', 'a', 'a'],
    currentIndex: 1,
    positionMs: 200,
  });
  write.reply(reply(2, ['b', 'a', 'a'], 1, 200));
  assertEquals(await moved, 'applied');
  assertEquals(saved.state.entries.map((entry) => entry.id), [
    second.id,
    playing.id,
    first.id,
  ]);
  const remove = saved.write({
    entries: [playing, first],
    currentIndex: 0,
    positionMs: 200,
  });
  fixture.take('/me/queue', 'PUT').reject(
    new ApiError(409, { code: 'queue_conflict' }),
  );
  await settled();
  const reload = fixture.take('/me/queue');
  fixture.change({ 'saved-queue': { ids: '*', aspects: ['position'] } });
  assertEquals(
    await saved.write({
      entries: [playing, first],
      currentIndex: 0,
      positionMs: 400,
    }),
    undefined,
  );
  assertEquals(fixture.calls.length, 0);
  reload.reply(reply(3, ['c']));
  await settled();
  fixture.take('/me/queue').reply(reply(4, ['c']));
  assertEquals(await remove, 'conflict');
  assertEquals(saved.state.version, 4);
  assertEquals(saved.state.entries.map((entry) => entry.songId), ['c']);
  assertEquals(fixture.calls.length, 0);
  saved.dispose();
});

Deno.test('saved queue refreshes on invalidation and rejects a reply from a previous account', async () => {
  const fixture = playbackFixture();
  const saved = createSavedQueue(fixture);
  const start = saved.start();
  fixture.take('/me/queue').reply(reply(1, ['a'], 0, 140));
  await start;
  fixture.change({ 'saved-queue': { ids: '*', aspects: ['position'] } });
  const stale = fixture.take('/me/queue');
  fixture.api.advanceGeneration();
  saved.reset();
  stale.reply(reply(2, ['a'], 0, 200));
  await settled();
  assertEquals(saved.state.version, null);
  assertEquals(saved.state.entries, []);
  saved.dispose();
});

for (const change of ['insert', 'remove', 'duplicate'] as const) {
  Deno.test(`saved queue retains shared occurrence objects across visibility ${change}`, async () => {
    const fixture = playbackFixture();
    const saved = createSavedQueue(fixture);
    const ids = change === 'duplicate' ? ['a', 'b', 'a', 'c'] : ['a', 'b', 'c'];
    const current = change === 'duplicate' ? 2 : 0;
    const start = saved.start();
    fixture.take('/me/queue').reply(reply(1, ids, current));
    await start;
    const old = saved.state.entries;
    const next = change === 'remove' ? ['a', 'c'] : ['x', ...ids];
    fixture.change({ 'saved-queue': { ids: '*', aspects: [] } });
    fixture.take('/me/queue').reply(
      reply(2, next, current + (change === 'remove' ? 0 : 1)),
    );
    await saved.idle();
    assertEquals(saved.state.entries.map((entry) => entry.songId), next);
    const retained = saved.state.entries.filter((entry) => old.includes(entry));
    assertEquals(retained, change === 'remove' ? [old[0], old[2]] : old);
    assertEquals(saved.state.entries[saved.state.currentIndex], old[current]);
    saved.dispose();
  });
}

Deno.test('saved queue gives its turn to one waiter at a time, in their order', async () => {
  const fixture = playbackFixture();
  const saved = createSavedQueue(fixture);
  const start = saved.start();
  const results: string[] = [];
  function waiter(name: string, currentIndex: number) {
    return saved.next(() => saved.write({ ...saved.state, currentIndex })).then(
      (result) => results.push(`${name} ${result}`),
    );
  }
  // The next song and a waiting move: neither may lose its turn.
  const both = [waiter('song', 1), waiter('move', 0)];
  assertEquals(fixture.calls.length, 1, 'both wait for the read');
  fixture.take('/me/queue').reply(reply(1, ['a', 'b']));
  await start;
  for (const [version, currentIndex] of [[2, 1], [3, 0]]) {
    for (let i = 0; i < 6; i++) await settled();
    const write = fixture.take('/me/queue', 'PUT');
    assertEquals(
      (write.options.body as { currentIndex: number }).currentIndex,
      currentIndex,
    );
    assertEquals(fixture.calls.length, 0);
    write.reply(reply(version, ['a', 'b'], currentIndex));
  }
  await Promise.all(both);
  assertEquals(results, ['song applied', 'move applied']);
  saved.dispose();
});
