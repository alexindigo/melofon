import { assert, assertEquals } from '@std/assert';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { createPersistence } from '../src/persistence.ts';
import { createPlayer, planRestore } from '../src/player.ts';
import { createPlayback } from '../src/playback.ts';
import { createPodcastProgress } from '../src/podcast-progress.ts';
import { createNotify } from '../src/notify.ts';
import type { NowPlaying } from '../src/nowplaying.ts';
import type { QueueSnapshot } from '../src/queue-source.ts';
import { authFixture } from './helpers/authentication.ts';
import { stopped } from './helpers/queue.ts';
import { oldSaveQueue, oldSaveState } from './helpers/owner-entry-v058.ts';

async function restoredOldPosition(
  positionMs: number,
  replacement?: 'same' | 'different',
) {
  const f = await authFixture();
  let store = f.store;
  const bob = await f.auth.users.create(f.admin.id, {
    username: 'bob',
    password: 'password-bob',
    role: 'user',
  });
  const channel = await store.podcasts.add('https://podcast.test/owner-entry');
  await store.podcasts.saveFeed(channel.id, {
    title: 'Show',
    description: null,
    imageUrl: null,
    episodes: ['one', 'two'].map((guid) => ({
      guid,
      title: guid,
      description: null,
      publishDate: null,
      enclosureUrl: `https://podcast.test/${guid}.wav`,
      contentType: 'audio/wav',
      enclosureLength: null,
      duration: 3600,
    })),
  }, 1);
  const [episode, other] = await store.podcasts.episodes(channel.id);
  for (const target of [episode, other]) {
    await store.podcastProgress.set(f.admin.id, target.id, {
      positionMs: 9000,
      isPlayed: false,
      changedAtMs: 100,
    });
    await store.podcastProgress.set(bob.id, target.id, {
      positionMs: 30000,
      isPlayed: false,
      changedAtMs: 200,
    });
  }
  let queue: QueueSnapshot = {
    items: [{ id: 1, reference: { kind: 'episode', id: episode.id } }],
    nextId: 2,
    version: 1,
  };
  const state = {
    ...stopped,
    state: 'pause' as const,
    currentIndex: 0,
    positionMs: 9000,
    ownerUserId: f.admin.id,
  };
  await store.playback.saveQueue(1, queue, state);
  const target = replacement === 'different' ? other : episode;
  if (replacement) {
    const id = await store.players.reserveQueueIds(1);
    queue = {
      items: [{ id, reference: { kind: 'episode', id: target.id } }],
      nextId: id + 1,
      version: 2,
    };
  }
  await oldSaveQueue(rawSql(store), 1, queue);
  await oldSaveState(rawSql(store), 1, { ...state, positionMs });
  await store.close();
  store = await openStore(f.dir);
  const persistence = createPersistence(store);
  const progress = createPodcastProgress(store, createNotify());
  let clock = 0;
  const player = createPlayer({
    now: () => clock,
    monotonicNow: () => clock,
  });
  const playback = createPlayback({
    player,
    cfg: {},
    nowPlaying: {} as NowPlaying,
    library: { getSong: () => Promise.resolve(null) },
    persistence,
    podcastProgress: progress,
    reserveQueueIds: (count) => store.players.reserveQueueIds(count),
  });
  const saved = await persistence.loadPlayerState();
  const restored = await planRestore({
    queue: await persistence.loadQueue(),
    saved,
    resolve: (reference) =>
      Promise.resolve(
        reference.kind !== 'episode' ? null : {
          reference,
          facts: {
            kind: 'episode' as const,
            channelId: channel.id,
            title: target.title,
            artistName: 'Show',
            durationMs: 3600000,
          },
        },
      ),
    nowMs: saved!.updatedAtMs,
    maxAgeMs: 1000,
    selectedOutputPresent: true,
  });
  assert(restored);
  await playback.restore(restored);
  return {
    saved,
    player,
    playback,
    progress,
    persistence,
    episodeId: target.id,
    originalEpisodeId: episode.id,
    entryId: queue.items[0].id,
    aliceId: f.admin.id,
    bobId: bob.id,
    advance(ms: number) {
      clock += ms;
    },
    async drain() {
      await progress.drain();
      await persistence.drain();
    },
    async close() {
      await playback.close();
      await progress.close();
      await persistence.close();
      await store.close();
      await Deno.remove(f.dir, { recursive: true });
    },
  };
}

Deno.test('owner-entry: same occurrence keeps Alice and saves real old-writer position after movement', async () => {
  for (const oldPosition of [1000, 60000]) {
    for (const commander of ['Alice', 'Bob']) {
      const f = await restoredOldPosition(oldPosition);
      try {
        assertEquals(f.player.status().current?.id, 1);
        assertEquals(f.player.status().itemProgressMs, oldPosition);
        assertEquals(f.saved?.ownerUserId, f.aliceId);
        const aliceBefore = {
          positionMs: 9000,
          isPlayed: false,
          changedAtMs: 100,
        };
        const bobBefore = {
          positionMs: 30000,
          isPlayed: false,
          changedAtMs: 200,
        };
        assertEquals(await f.progress.get(f.aliceId, f.episodeId), aliceBefore);
        assertEquals(await f.progress.get(f.bobId, f.episodeId), bobBefore);
        const source = {
          kind: 'http' as const,
          userId: commander === 'Alice' ? f.aliceId : f.bobId,
          user: commander.toLowerCase(),
        };
        await f.playback.play(source);
        f.playback.pause(source);
        await f.drain();
        assertEquals(await f.progress.get(f.aliceId, f.episodeId), aliceBefore);
        assertEquals(await f.progress.get(f.bobId, f.episodeId), bobBefore);
        assertEquals(
          (await f.persistence.loadPlayerState())?.ownerUserId,
          f.aliceId,
        );
        await f.playback.play(source);
        f.advance(1234);
        f.playback.pause(source);
        await f.drain();
        const aliceAfter = await f.progress.get(f.aliceId, f.episodeId);
        assertEquals(aliceAfter?.positionMs, oldPosition + 1234);
        assertEquals(aliceAfter?.isPlayed, false);
        assert(aliceAfter!.changedAtMs > aliceBefore.changedAtMs);
        assertEquals(await f.progress.get(f.bobId, f.episodeId), bobBefore);
        assertEquals(f.player.status().itemProgressMs, oldPosition + 1234);
        const saved = await f.persistence.loadPlayerState();
        assertEquals(saved?.positionMs, oldPosition + 1234);
        assertEquals(saved?.ownerUserId, f.aliceId);
      } finally {
        await f.close();
      }
    }
  }
});

Deno.test('owner-entry: different occurrence loads unowned and Bob Play adopts at the real cursor', async () => {
  for (const replacement of ['same', 'different'] as const) {
    const f = await restoredOldPosition(60000, replacement);
    try {
      assertEquals(f.saved?.ownerUserId ?? null, null);
      assertEquals(f.player.status().current?.id, f.entryId);
      assert(f.entryId > 1);
      assertEquals(f.player.status().itemProgressMs, 60000);
      const aliceBefore = {
        positionMs: 9000,
        isPlayed: false,
        changedAtMs: 100,
      };
      const bobBefore = {
        positionMs: 30000,
        isPlayed: false,
        changedAtMs: 200,
      };
      assertEquals(await f.progress.get(f.aliceId, f.episodeId), aliceBefore);
      const source = { kind: 'http' as const, userId: f.bobId, user: 'bob' };
      await f.playback.play(source);
      f.playback.pause(source);
      await f.drain();
      assertEquals(
        (await f.persistence.loadPlayerState())?.ownerUserId,
        f.bobId,
      );
      assertEquals(await f.progress.get(f.aliceId, f.episodeId), aliceBefore);
      assertEquals(await f.progress.get(f.bobId, f.episodeId), bobBefore);
      await f.playback.play(source);
      f.advance(1234);
      f.playback.pause(source);
      await f.drain();
      const bobAfter = await f.progress.get(f.bobId, f.episodeId);
      assertEquals(bobAfter?.positionMs, 61234);
      assertEquals(bobAfter?.isPlayed, false);
      assert(bobAfter!.changedAtMs > bobBefore.changedAtMs);
      assertEquals(await f.progress.get(f.aliceId, f.episodeId), aliceBefore);
      assertEquals(
        await f.progress.get(f.aliceId, f.originalEpisodeId),
        aliceBefore,
      );
      assertEquals(f.player.status().itemProgressMs, 61234);
      const saved = await f.persistence.loadPlayerState();
      assertEquals(saved?.positionMs, 61234);
      assertEquals(saved?.ownerUserId, f.bobId);
    } finally {
      await f.close();
    }
  }
});
