import { assert, assertEquals } from '@std/assert';
import { createPlayer, planRestore } from '../src/player.ts';
import {
  catalogMedia,
  createQueueResolver,
  type QueueSnapshot,
} from '../src/queue-source.ts';
import type { SongRow } from '../src/library.ts';
import { stopped } from './helpers/queue.ts';

Deno.test('an episode is never withheld with unknown songs, even without its download', async () => {
  const reference = { kind: 'episode', id: 'episode-one' } as const;
  const queue: QueueSnapshot = {
    items: [
      { id: 1, reference: { kind: 'song', id: 'away' }, originalPos: 1 },
      { id: 2, reference, originalPos: 0 },
      { id: 3, reference, originalPos: 2 },
    ],
    nextId: 4,
    version: 7,
  };
  const resolve = createQueueResolver({
    getSong: () => Promise.resolve(null),
    getStation: () => Promise.resolve(null),
    getEpisode: () =>
      Promise.resolve({
        channelId: 'podcast-one',
        title: 'Episode one',
        artistName: 'Show',
        durationMs: 5000,
      }),
  });
  const saved = {
    ...stopped,
    state: 'pause' as const,
    currentIndex: 1,
    positionMs: 2345,
    updatedAtMs: 0,
    shuffle: true,
  };
  const snapshot = await planRestore({
    queue,
    saved,
    resolve,
    nowMs: 0,
    maxAgeMs: 0,
    selectedOutputPresent: false,
    scanned: false,
  });
  assert(snapshot);
  assertEquals(snapshot.queue.map(({ id }) => id), [2, 3]);
  assertEquals(snapshot.withheld?.entries.map(({ id }) => id), [1]);
  assertEquals([snapshot.currentIndex, snapshot.positionMs], [0, 2345]);
  const player = createPlayer();
  player.restore(snapshot);
  assertEquals(player.queueSnapshot().items, queue.items);
  assertEquals(player.placeSnapshot(), {
    state: 'pause',
    currentIndex: 1,
    positionMs: 2345,
  });
  // Only the song comes back from the first scan. Neither episode is replaced,
  // duplicated or moved, and the saved cursor still names the same occurrence.
  assert(player.returnWithheld([{
    ...catalogMedia({ id: 'away', durationMs: 5000 } as SongRow),
    id: 1,
  }]));
  assertEquals(player.queueSnapshot().items, queue.items);
  assertEquals(player.placeSnapshot().currentIndex, 1);
  assertEquals(player.placeSnapshot().positionMs, 2345);
});
