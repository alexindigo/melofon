import { assert, assertEquals } from '@std/assert';
import {
  add,
  controlFixture,
  position,
  progressPath,
} from '../helpers/podcast-progress-control.ts';

/** Only fixture startup differs: the second OS process never seeds the graph. */
async function processPhase(root: string, phase: 'first' | 'second') {
  const t = await controlFixture({ root, existing: phase === 'second' });
  const { alice, bob, aliceId, bobId, f } = t.graph, [id] = t.ids;
  try {
    let startPositionMs: number;
    let restored;
    if (phase === 'first') {
      await alice(progressPath(id), 'PUT', { positionMs: 600000 });
      await bob(progressPath(id), 'PUT', { positionMs: 1500000 });
      await add(alice, [id]);
      startPositionMs = (await bob('/players/1')).player.positionMs;
      assertEquals(startPositionMs, 600000);
    } else {
      const saved = await f.store.playback.loadPlayerState(1);
      assertEquals(
        [saved?.ownerUserId, saved?.positionMs, saved?.state],
        [aliceId, 700000, 'pause'],
      );
      const view = (await bob('/players/1')).player;
      assertEquals([view.positionMs, view.state], [700000, 'paused']);
      const privatePlace = await position(alice, id);
      assertEquals(
        [privatePlace.positionMs, privatePlace.isPlayed],
        [2500000, true],
      );
      restored = {
        snapshot: saved,
        queue: await f.store.playback.loadQueue(1),
        playerPositionMs: view.positionMs,
        alice: privatePlace,
      };
      await bob('/players/1/play', 'POST', {});
      startPositionMs = (await alice('/players/1')).player.positionMs;
      assertEquals(startPositionMs, 700000);
      const viewAfterPlay = t.players.get(1).playerView();
      assertEquals(
        t.players.get(1).openSource(
          viewAfterPlay.current!.id,
          viewAfterPlay.generation,
        )?.startMs,
        700000,
      );
    }
    const bobBefore = await position(bob, id);
    const offset = phase === 'first' ? 700000 : 710000;
    await bob('/players/1/seek', 'POST', { positionMs: offset });
    await bob('/players/1/pause', 'POST', {});
    t.players.get(1).checkpoint();
    await t.drain();
    const checkpoint = await f.store.playback.loadPlayerState(1);
    assertEquals(
      [checkpoint?.ownerUserId, checkpoint?.positionMs, checkpoint?.state],
      [aliceId, offset, 'pause'],
    );
    const aliceAfter = await position(alice, id);
    const bobAfter = await position(bob, id);
    assertEquals([aliceAfter.positionMs, aliceAfter.isPlayed], [offset, false]);
    assertEquals(bobAfter.positionMs, 1500000);
    assertEquals(bobAfter, bobBefore);
    const queue = await f.store.playback.loadQueue(1);
    assertEquals(queue.items.length, 1);
    assertEquals(queue.items[0].reference, { kind: 'episode', id });
    const playerIds = (await f.store.players.list()).map(({ id }) => id);
    assertEquals(playerIds, [1, 2]);
    const closed = await t.close();
    assertEquals(closed, {
      released: ['players', 'reports', 'persistence', 'http/progress/store'],
      failed: [],
    });
    assert((await Deno.stat(`${root}/short.wav`)).isFile);
    return {
      phase,
      pid: Deno.pid,
      root,
      tmpdir: Deno.env.get('TMPDIR'),
      aliceId,
      bobId,
      channelId: t.channel.id,
      episodeIds: t.ids,
      playerIds,
      entryId: queue.items[0].id,
      startPositionMs,
      restored,
      checkpoint,
      queue,
      alice: aliceAfter,
      bob: bobAfter,
      closed,
    };
  } finally {
    // Idempotent release also covers any assertion failure in either phase.
    await t.close();
  }
}

export type ProcessReceipt = Awaited<ReturnType<typeof processPhase>>;

if (import.meta.main) {
  const [root, phase] = Deno.args;
  assert(root && (phase === 'first' || phase === 'second'));
  console.log(
    `PROCESS_RECEIPT ${JSON.stringify(await processPhase(root, phase))}`,
  );
}
