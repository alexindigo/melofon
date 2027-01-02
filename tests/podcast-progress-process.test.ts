import { assert, assertEquals } from '@std/assert';
import { openStore } from '../src/store/index.ts';
import type { ProcessReceipt } from './fixtures/podcast-progress-process.ts';
import { processOutput } from './helpers/fixture-process.ts';

/** The child's result is accepted only after the OS reports its zero exit. */
async function runPhase(root: string, phase: 'first' | 'second') {
  let child!: Deno.ChildProcess;
  const result = await processOutput((signal) => {
    child = new Deno.Command(Deno.execPath(), {
      args: [
        'run',
        '--frozen',
        '--cached-only',
        '--node-modules-dir=manual',
        '--allow-all',
        'tests/fixtures/podcast-progress-process.ts',
        root,
        phase,
      ],
      stdout: 'piped',
      stderr: 'piped',
      signal,
    }).spawn();
    return child.output();
  });
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  assertEquals(result.code, 0, `${phase}: ${stdout}\n${stderr}`);
  assertEquals(result.signal, null);
  const lines = stdout.split('\n').filter((line) =>
    line.startsWith('PROCESS_RECEIPT ')
  );
  assertEquals(lines.length, 1, stdout);
  const receipt: ProcessReceipt = JSON.parse(
    lines[0].slice('PROCESS_RECEIPT '.length),
  );
  assertEquals(receipt.pid, child.pid);
  assert(receipt.pid !== Deno.pid);
  assertEquals(receipt.phase, phase);
  assertEquals(receipt.root, root);
  assertEquals(receipt.tmpdir, Deno.env.get('TMPDIR'));
  assertEquals(receipt.closed, {
    released: ['players', 'reports', 'persistence', 'http/progress/store'],
    failed: [],
  });
  return { ...receipt, exitCode: result.code, signal: result.signal };
}

Deno.test('podcast process boundary: Bob controls Alice across two disk-backed Deno processes', async () => {
  const root = await Deno.makeTempDir({ prefix: 'podcast-progress-process-' });
  let removed = false;
  try {
    const first = await runPhase(root, 'first');
    const id = first.episodeIds[0];
    const store = await openStore(`${root}/db`);
    let seedClosed = false;
    let seed;
    try {
      const snapshot = await store.playback.loadPlayerState(1);
      const queue = await store.playback.loadQueue(1);
      const players = await store.players.list();
      const channels = await store.podcasts.channels();
      const episodes = await store.podcasts.episodes(first.channelId);
      assertEquals(snapshot, first.checkpoint);
      const bob = (await store.podcastProgress.getMany(first.bobId, [id]))[id];
      assertEquals(bob, first.bob);
      const conflict = {
        positionMs: 2500000,
        isPlayed: true,
        changedAtMs: Date.now(),
      };
      assertEquals(
        await store.podcastProgress.set(first.aliceId, id, conflict),
        conflict,
      );
      assertEquals(await store.playback.loadPlayerState(1), snapshot);
      assertEquals(await store.playback.loadQueue(1), queue);
      assertEquals(await store.players.list(), players);
      assertEquals(await store.podcasts.channels(), channels);
      assertEquals(await store.podcasts.episodes(first.channelId), episodes);
      assertEquals(
        (await store.podcastProgress.getMany(first.bobId, [id]))[id],
        bob,
      );
      seed = { snapshot, queue, players, channels, episodes, conflict };
    } finally {
      await store.close();
      seedClosed = true;
    }
    const second = await runPhase(root, 'second');
    assert(first.pid !== second.pid, 'a real new OS process must reopen disk');
    assertEquals(second.aliceId, first.aliceId);
    assertEquals(second.bobId, first.bobId);
    assertEquals(second.channelId, first.channelId);
    assertEquals(second.episodeIds, first.episodeIds);
    assertEquals(second.playerIds, first.playerIds);
    assertEquals(second.entryId, first.entryId);
    assertEquals(second.bob, first.bob);
    assertEquals(second.restored?.snapshot, seed.snapshot);
    // Each start reserves numbers for new entries, so the counter moves on.
    const { nextId, ...restored } = second.restored!.queue!;
    assertEquals({ ...restored, nextId: seed.queue.nextId }, seed.queue);
    assert(nextId >= seed.queue.nextId);
    assertEquals(second.restored?.alice, seed.conflict);
    assertEquals(second.queue.items, seed.queue.items);
    assert(second.queue.nextId >= seed.queue.nextId);
    const final = await openStore(`${root}/db`);
    let finalClosed = false;
    let finalFacts;
    try {
      const saved = await final.playback.loadPlayerState(1);
      assertEquals(saved, second.checkpoint);
      assertEquals(
        [saved?.ownerUserId, saved?.positionMs],
        [first.aliceId, 710000],
      );
      assertEquals(await final.playback.loadQueue(1), second.queue);
      const alice =
        (await final.podcastProgress.getMany(first.aliceId, [id]))[id];
      // An unchanged paused close must preserve the complete personal row.
      assertEquals(alice, second.alice);
      const bob = (await final.podcastProgress.getMany(first.bobId, [id]))[id];
      assertEquals(
        bob,
        first.bob,
      );
      assertEquals(
        (await final.players.list()).map(({ id }) => id),
        first.playerIds,
      );
      assertEquals(await final.podcasts.channels(), seed.channels);
      assertEquals(
        await final.podcasts.episodes(first.channelId),
        seed.episodes,
      );
      finalFacts = { snapshot: saved, alice, bob };
    } finally {
      await final.close();
      finalClosed = true;
    }
    await Deno.remove(root, { recursive: true });
    removed = true;
    console.log(`PROCESS_ACCEPTANCE ${
      JSON.stringify({
        first,
        seed: {
          conflict: seed.conflict,
          snapshotUnchanged: true,
          queueUnchanged: true,
          storeClosed: seedClosed,
        },
        second,
        finalFacts,
        finalStoreClosed: finalClosed,
        rootRemoved: removed,
      })
    }`);
  } finally {
    if (!removed) await Deno.remove(root, { recursive: true });
  }
});
