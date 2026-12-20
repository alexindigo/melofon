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
