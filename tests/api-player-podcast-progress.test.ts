import { assert, assertEquals } from '@std/assert';
import {
  add,
  type Api,
  controlFixture,
  episodePath,
  people,
  position,
  progressPath,
} from './helpers/podcast-progress-control.ts';
import { episodeFixture } from './helpers/episode-playback.ts';
import { exact, until } from './helpers/concurrent-playback.ts';
import { pcmOrigin } from '../src/pcm-origin.ts';
import { rawSql } from '../src/store/testing.ts';
import type { PlaybackSource } from '../src/player.ts';

function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name: `podcast player HTTP: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}

for (const restored of [false, true]) {
  for (
    const exit of [
      'shutdown',
      'clear',
      'skip',
      'removal',
      'replace',
      'second-stop',
      'import',
    ] as const
  ) {
    test(`movement guard: ${restored ? 'restored' : 'saved'} paused ${exit} preserves exact newer 2400000 row`, async () => {
      const t = await controlFixture();
      try {
        const [id, other] = t.ids;
        await t.graph.alice(progressPath(id), 'PUT', { positionMs: 600000 });
        const { items } = await add(t.graph.alice, [id, other]);
        await t.graph.bob(
          `/players/1/${exit === 'second-stop' ? 'stop' : 'pause'}`,
          'POST',
          {},
        );
        await t.graph.f.podcastProgress.drain();
        if (restored) await t.reopen(async () => {});
        const { alice, bob, f, aliceId } = t.graph;
        await alice(progressPath(id), 'PUT', { positionMs: 2400000 });
        const expected = await position(alice, id);
        assertEquals(expected.positionMs, 2400000);
        if (exit === 'shutdown') await t.players.get(1).close();
        else if (exit === 'clear') await bob('/players/1/queue', 'DELETE');
        else if (exit === 'skip') await bob('/players/1/next', 'POST', {});
        else if (exit === 'removal') {
          await bob(`/players/1/queue/items/${items[0].entryId}`, 'DELETE');
        } else if (exit === 'replace') await add(bob, [other]);
        else if (exit === 'second-stop') {
          await bob('/players/1/stop', 'POST', {});
        } else {
          await t.players.get(1).queueImport(
            {
              items: [],
              currentIndex: null,
              positionMs: 0,
              repeat: 'off',
              consume: false,
            },
            { mode: 'replace' },
            undefined,
            (change) => Promise.resolve(change()),
          );
        }
        await f.podcastProgress.drain();
        assertEquals(await f.podcastProgress.get(aliceId, id), expected);
      } finally {
        await t.close();
      }
    });
  }
}

test('movement guard: paused manual played survives shutdown with its exact timestamp', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, f, aliceId } = t.graph, [id] = t.ids;
    await alice(progressPath(id), 'PUT', { positionMs: 600000 });
    await add(alice, [id]);
    await bob('/players/1/pause', 'POST', {});
    await f.podcastProgress.drain();
    await alice(progressPath(id), 'PUT', { isPlayed: true });
    const expected = await position(alice, id);
    await t.players.get(1).close();
    await f.podcastProgress.drain();
    assertEquals(await f.podcastProgress.get(aliceId, id), expected);
  } finally {
    await t.close();
  }
});

test('movement guard: paused unowned adoption and resume alone preserve the adopting person row', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, f, aliceId } = t.graph, [id] = t.ids;
    await alice(progressPath(id), 'PUT', { positionMs: 2400000 });
    const expected = await position(alice, id);
    await t.players.get(1).queueAddReferences([{ kind: 'episode', id }], {
      startPlaying: true,
    });
    t.advance(600000);
    t.players.get(1).pause();
    await alice('/players/1/play', 'POST', {});
    assertEquals((await bob('/players/1')).player.positionMs, 600000);
    await bob('/players/1/pause', 'POST', {});
    await t.players.get(1).close();
    await f.podcastProgress.drain();
    assertEquals(await f.podcastProgress.get(aliceId, id), expected);
  } finally {
    await t.close();
  }
});

for (const selection of ['next', 'replace'] as const) {
  test(`movement guard: idle same-episode ${selection} reads newer 2400000 instead of outgoing 600000`, async () => {
    const t = await controlFixture();
    try {
      const { alice, bob, f, aliceId } = t.graph, [id] = t.ids;
      await alice(progressPath(id), 'PUT', { positionMs: 600000 });
      const { items } = await add(alice, [id, id]);
      await bob('/players/1/pause', 'POST', {});
      await f.podcastProgress.drain();
      await alice(progressPath(id), 'PUT', { positionMs: 2400000 });
      const expected = await position(alice, id);
      if (selection === 'next') await alice('/players/1/next', 'POST', {});
      else await add(alice, [id]);
      const playback = t.players.get(1), view = playback.playerView();
      assert(view.current?.id !== Number(items[0].entryId));
      assertEquals(
        playback.openSource(view.current!.id, view.generation)?.startMs,
        2400000,
      );
      await f.podcastProgress.drain();
      assertEquals(await f.podcastProgress.get(aliceId, id), expected);
    } finally {
      await t.close();
    }
  });
  test(`movement guard: idle same-episode ${selection} honors a manual played row`, async () => {
    const t = await controlFixture();
    try {
      const { alice, f, aliceId } = t.graph, [id] = t.ids;
      await alice(progressPath(id), 'PUT', { positionMs: 600000 });
      await add(alice, [id, id]);
      await alice('/players/1/pause', 'POST', {});
      await f.podcastProgress.drain();
      await alice(progressPath(id), 'PUT', { isPlayed: true });
      const expected = await position(alice, id);
      if (selection === 'next') await alice('/players/1/next', 'POST', {});
      else await add(alice, [id]);
      const playback = t.players.get(1), view = playback.playerView();
      assertEquals(
        playback.openSource(view.current!.id, view.generation)?.startMs,
        0,
      );
      await f.podcastProgress.drain();
      assertEquals(await f.podcastProgress.get(aliceId, id), expected);
    } finally {
      await t.close();
    }
  });
}

for (const exit of ['clear', 'shutdown'] as const) {
  test(`movement guard: real playing ${exit} still replaces a newer private row`, async () => {
    const t = await controlFixture();
    try {
      const { alice, f, aliceId } = t.graph, [id] = t.ids;
      await alice(progressPath(id), 'PUT', { positionMs: 600000 });
      await add(alice, [id]);
      await alice(progressPath(id), 'PUT', { positionMs: 2400000 });
      t.advance(1234);
      if (exit === 'clear') await alice('/players/1/queue', 'DELETE');
      else await t.players.get(1).close();
      await f.podcastProgress.drain();
      assertEquals(
        (await f.podcastProgress.get(aliceId, id))?.positionMs,
        601234,
      );
    } finally {
      await t.close();
    }
  });
}

for (const intent of ['seek', 'same-offset seek', 'restart'] as const) {
  test(`movement guard: paused explicit ${intent} counts without audible advance`, async () => {
    const t = await controlFixture();
    try {
      const { alice, f, aliceId } = t.graph, [id] = t.ids;
      const baseline = intent === 'restart' ? 0 : 600000;
      await alice(progressPath(id), 'PUT', { positionMs: baseline });
      await add(alice, [id]);
      await alice('/players/1/pause', 'POST', {});
      await f.podcastProgress.drain();
      await alice(progressPath(id), 'PUT', { positionMs: 2400000 });
      if (intent === 'restart') await alice('/players/1/restart', 'POST', {});
      else {
        await alice('/players/1/seek', 'POST', {
          positionMs: intent === 'seek' ? 700000 : baseline,
        });
      }
      await t.players.get(1).close();
      await f.podcastProgress.drain();
      assertEquals(
        (await f.podcastProgress.get(aliceId, id))?.positionMs,
        intent === 'seek' ? 700000 : baseline,
      );
    } finally {
      await t.close();
    }
  });
}

test('Bob controls Alice 600000 without taking her entry or his 1500000', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, f, aliceId, bobId } = t.graph, [id] = t.ids;
    await alice(progressPath(id), 'PUT', { positionMs: 600000 });
    await bob(progressPath(id), 'PUT', { positionMs: 1500000 });
    await add(alice, [id]);
    await alice('/players/1/pause', 'POST', {});
    await f.podcastProgress.drain();
    await alice(progressPath(id), 'PUT', { positionMs: 900000 });
    await bob('/players/1/play', 'POST', {});
    assertEquals((await bob('/players/1')).player.positionMs, 600000);
    await bob('/players/1/seek', 'POST', { positionMs: 700000 });
    await bob('/players/1/pause', 'POST', {});
    await f.podcastProgress.drain();
    assertEquals((await position(alice, id)).positionMs, 700000);
    assertEquals((await position(bob, id)).positionMs, 1500000);
    assertEquals(
      t.players.get(1).serverNowPlayingView()?.commander?.id,
      bobId,
    );
    for (const patch of [{ positionMs: 0 }, { isPlayed: true }]) {
      await alice(progressPath(id), 'PUT', patch);
      assertEquals((await bob('/players/1')).player.positionMs, 700000);
    }
    await bob('/players/1/play', 'POST', {});
    assertEquals((await bob('/players/1')).player.positionMs, 700000);
    await bob('/players/1/seek', 'POST', { positionMs: 0 });
    assertEquals((await alice('/players/1')).player.positionMs, 0);
    await bob('/players/1/pause', 'POST', {});
    await f.podcastProgress.drain();
    assertEquals((await position(alice, id)).positionMs, 0);
    assertEquals((await position(bob, id)).positionMs, 1500000);
    assert(aliceId !== bobId);
    // DTO privacy is asserted on both identities, independent of public commander.
    for (const call of [alice, bob]) {
      for (const path of ['/players/1', '/players/1/queue', '/now-playing']) {
        const json = JSON.stringify(await call(path));
        assert(
          !/"(?:ownerUserId|owner_user_id|progress|changedAtMs|isPlayed)"/.test(
            json,
          ),
        );
      }
    }
  } finally {
    await t.close();
  }
});

test('podcast same-entry Next authenticated Bob starts at his place and saves only his movement', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, f, aliceId, bobId } = t.graph, [id] = t.ids;
    await alice(progressPath(id), 'PUT', { positionMs: 600000 });
    await bob(progressPath(id), 'PUT', { positionMs: 900000 });
    const { items } = await add(alice, [id]);
    const playback = t.players.get(1);
    await playback.setShuffle(true);
    await playback.setRepeat('all');
    t.advance(1234);
    const bobBefore = await position(bob, id);
    await bob('/players/1/next', 'POST', {});
    const view = playback.playerView();
    assertEquals(view.current?.id, Number(items[0].entryId));
    assertEquals(
      playback.openSource(view.current!.id, view.generation)?.startMs,
      900000,
    );
    await t.drain();
    assertEquals(
      (await f.store.playback.loadPlayerState(1))?.ownerUserId,
      bobId,
    );
    const aliceAfter = await position(alice, id);
    assertEquals(aliceAfter.positionMs, 601234);
    assertEquals(await position(bob, id), bobBefore);
    await alice('/players/1/pause', 'POST', {});
    await t.drain();
    assertEquals(await position(bob, id), bobBefore);
    await alice('/players/1/play', 'POST', {});
    t.advance(1000);
    await alice('/players/1/pause', 'POST', {});
    await t.drain();
    assertEquals((await position(bob, id)).positionMs, 901000);
    assertEquals(await f.podcastProgress.get(aliceId, id), aliceAfter);
  } finally {
    await t.close();
  }
});

for (const moved of [false, true]) {
  for (const row of ['place', 'none', 'played'] as const) {
    test(`explicit current HTTP Bob ${row}, Alice moved=${moved}`, async () => {
      const t = await controlFixture();
      try {
        const { alice, bob, f, aliceId, bobId } = t.graph, [id] = t.ids;
        await alice(progressPath(id), 'PUT', { positionMs: 600000 });
        if (row !== 'none') {
          await bob(progressPath(id), 'PUT', {
            positionMs: 900000,
          });
          if (row === 'played') {
            await bob(progressPath(id), 'PUT', { isPlayed: true });
          }
        }
        const bobBefore = await position(bob, id);
        const { items } = await add(alice, [id]);
        if (moved) t.advance(1234);
        else await alice('/players/1/pause', 'POST', {});
        await f.podcastProgress.drain();
        await alice(progressPath(id), 'PUT', { positionMs: 2400000 });
        const aliceBefore = await position(alice, id);
        await bob('/players/1/play', 'POST', { entryId: items[0].entryId });
        const playback = t.players.get(1), view = playback.playerView();
        assertEquals(
          playback.openSource(view.current!.id, view.generation)?.startMs,
          row === 'place' ? 900000 : 0,
        );
        await t.drain();
        assertEquals(
          (await f.store.playback.loadPlayerState(1))?.ownerUserId,
          bobId,
        );
        const aliceAfter = await position(alice, id);
        if (moved) assertEquals(aliceAfter.positionMs, 601234);
        else assertEquals(aliceAfter, aliceBefore);
        assertEquals(await position(bob, id), bobBefore);
        await bob(progressPath(id), 'PUT', { positionMs: 1800000 });
        const newerBob = await position(bob, id);
        await alice('/players/1/pause', 'POST', {});
        await f.podcastProgress.drain();
        assertEquals(await f.podcastProgress.get(bobId, id), newerBob);
        assertEquals(await f.podcastProgress.get(aliceId, id), aliceAfter);
      } finally {
        await t.close();
      }
    });
  }
}

test('native explicit current HTTP Bob selection reaches reader and receiver at his place', async () => {
  const t = await episodeFixture([4410, 4410], [44100 * 3 + 77]);
  try {
    const { alice, bob, aliceId, bobId } = await people(t.f.server.f);
    const [episode] = t.episodes;
    const { podcastProgress, store } = t.f.server.f;
    await alice(progressPath(episode.id), 'PUT', { positionMs: 500 });
    await bob(progressPath(episode.id), 'PUT', { positionMs: 1500 });
    // Keep the real queue current without allowing Alice's reader to start.
    const { items } = await add(alice, [episode.id], 1, false);
    const playback = t.f.players.get(1);
    await playback.restore({
      queue: playback.queueView().items,
      version: playback.queueView().version,
      currentIndex: 0,
      positionMs: 500,
      state: 'pause',
      ownerUserId: aliceId,
      repeat: 'off',
      shuffle: false,
      consume: false,
    });
    const starts: number[] = [];
    const open = playback.openSource;
    playback.openSource = function observePersonalStart(entryId, generation) {
      const source = open(entryId, generation);
      if (source) starts.push(source.startMs);
      return source;
    };
    await bob('/players/1/play', 'POST', { entryId: items[0].entryId });
    await t.stopped();
    assert(starts.includes(1500), JSON.stringify(starts));
    exact(t.played(), pcm(t.audio[0], 1500));
    await podcastProgress.drain();
    assertEquals((await position(alice, episode.id)).positionMs, 500);
    assertEquals((await position(bob, episode.id)).isPlayed, true);
    // Natural exhaustion clears owner; the last live snapshot was Bob's.
    assertEquals(
      (await store.podcastProgress.getMany(bobId, [episode.id]))[episode.id]
        .isPlayed,
      true,
    );
  } finally {
    await t.close();
  }
});

test('podcast same-entry Next native authenticated Bob reaches decoder and receiver at his own suffix', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const t = await episodeFixture([4410, 4410], [44100 * 3 + 77]);
  try {
    const { alice, bob, aliceId, bobId } = await people(t.f.server.f);
    const [episode] = t.episodes;
    const { podcastProgress, store } = t.f.server.f;
    await alice(progressPath(episode.id), 'PUT', { positionMs: 500 });
    await bob(progressPath(episode.id), 'PUT', { positionMs: 1500 });
    const { items } = await add(alice, [episode.id], 1, false);
    const playback = t.f.players.get(1);
    await playback.restore({
      queue: playback.queueView().items,
      version: playback.queueView().version,
      currentIndex: 0,
      positionMs: 500,
      state: 'pause',
      ownerUserId: aliceId,
      repeat: 'off',
      shuffle: false,
      consume: false,
    });
    await playback.setShuffle(true);
    await playback.setRepeat('all');
    const starts: number[] = [];
    const open = playback.openSource;
    playback.openSource = function observeNextPersonalStart(
      entryId,
      generation,
    ) {
      const source = open(entryId, generation);
      if (source) starts.push(source.startMs);
      return source;
    };
    const prepare = playback.prepareNextSource;
    playback.prepareNextSource = async function holdNextRead(...args) {
      entered.resolve();
      await release.promise;
      return await prepare(...args);
    };
    await bob('/players/1/next', 'POST', {});
    await until(() => starts.length > 0);
    assertEquals(starts[0], 1500);
    assertEquals(playback.playerView().current?.id, Number(items[0].entryId));
    await entered.promise;
    await podcastProgress.drain();
    await t.f.persistence.drain();
    assertEquals((await store.playback.loadPlayerState(1))?.ownerUserId, bobId);
    assertEquals((await position(alice, episode.id)).positionMs, 500);
    assertEquals((await position(bob, episode.id)).positionMs, 1500);
    // Bound the proof to this occurrence before the reader can prepare a repeat.
    await playback.setRepeat('off');
    await playback.setShuffle(false);
    release.resolve();
    await t.stopped();
    exact(t.played(), pcm(t.audio[0], 1500));
    await podcastProgress.drain();
    assertEquals((await position(alice, episode.id)).positionMs, 500);
    assertEquals((await position(bob, episode.id)).isPlayed, true);
  } finally {
    release.resolve();
    await t.close();
  }
});

for (const sameUser of [false, true]) {
  test(`two live players retain independent positions (same user=${sameUser})`, async () => {
    const t = await controlFixture();
    try {
      const { alice, bob, f } = t.graph, [id] = t.ids;
      await alice(progressPath(id), 'PUT', { positionMs: 600000 });
      await bob(progressPath(id), 'PUT', { positionMs: 1500000 });
      await add(alice, [id]);
      await add(sameUser ? alice : bob, [id], 2);
      await bob('/players/1/seek', 'POST', { positionMs: 700000 });
      await bob('/players/1/pause', 'POST', {});
      await alice('/players/2/seek', 'POST', { positionMs: 1600000 });
      await alice('/players/2/pause', 'POST', {});
      await f.podcastProgress.drain();
      assertEquals(
        (await position(alice, id)).positionMs,
        sameUser ? 1600000 : 700000,
      );
      assertEquals(
        (await position(bob, id)).positionMs,
        sameUser ? 1500000 : 1600000,
      );
      await alice(progressPath(id), 'PUT', { positionMs: 0 });
      assertEquals((await bob('/players/1')).player.positionMs, 700000);
      assertEquals((await bob('/players/2')).player.positionMs, 1600000);
    } finally {
      await t.close();
    }
  });
}

test('Next/Previous/select/restart/stop/clear and unknown adoption use occurrence ownership', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, f, aliceId, bobId } = t.graph, [one, two] = t.ids;
    await alice(progressPath(one), 'PUT', { positionMs: 600000 });
    await bob(progressPath(two), 'PUT', { positionMs: 1500000 });
    await add(alice, [one, two]);
    t.advance(1000);
    await bob('/players/1/next', 'POST', {});
    assertEquals((await alice('/players/1')).player.positionMs, 1500000);
    await f.podcastProgress.drain();
    assertEquals((await position(alice, one)).positionMs, 601000);
    await alice('/players/1/restart', 'POST', {});
    await alice('/players/1/seek', 'POST', { positionMs: 1000 });
    await alice('/players/1/previous', 'POST', {});
    assertEquals((await bob('/players/1')).player.current.episode.id, one);
    assertEquals((await bob('/players/1')).player.positionMs, 601000);
    await bob('/players/1/previous', 'POST', {});
    assertEquals((await alice('/players/1')).player.positionMs, 0);
    t.advance(2000);
    await bob('/players/1/stop', 'POST', {});
    await f.podcastProgress.drain();
    assertEquals((await position(alice, one)).positionMs, 2000);
    assertEquals((await position(bob, two)).positionMs, 1000);
    await bob('/players/1/queue', 'DELETE');
    // Unknown external callers have no authenticated native mutation route.
    // Seed that occurrence through core, then adopt through authenticated Play.
    await t.players.get(1).queueAddReferences([{ kind: 'episode', id: one }], {
      startPlaying: true,
    });
    t.advance(1234);
    t.players.get(1).pause();
    await f.podcastProgress.drain();
    assertEquals((await position(alice, one)).positionMs, 2000);
    await alice('/players/1/play', 'POST', {});
    assertEquals((await bob('/players/1')).player.positionMs, 1234);
    await bob('/players/1/pause', 'POST', {});
    await f.podcastProgress.drain();
    assertEquals((await position(alice, one)).positionMs, 2000);
    assertEquals(await f.podcastProgress.get(bobId, one), null);
    assertEquals((await f.podcastProgress.get(aliceId, one))?.positionMs, 2000);
  } finally {
    await t.close();
  }
});

test('full disk graph reopen retains owner and live offset over conflicting played private progress', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, aliceId, bobId } = t.graph, [id] = t.ids;
    await alice(progressPath(id), 'PUT', { positionMs: 600000 });
    await bob(progressPath(id), 'PUT', { positionMs: 1500000 });
    await add(alice, [id]);
    await bob('/players/1/seek', 'POST', { positionMs: 700000 });
    await bob('/players/1/pause', 'POST', {});
    await t.reopen(async (store) => {
      const saved = await store.playback.loadPlayerState(1);
      assertEquals([saved?.ownerUserId, saved?.positionMs], [aliceId, 700000]);
      await store.podcastProgress.set(aliceId, id, {
        positionMs: 2500000,
        isPlayed: true,
        changedAtMs: Date.now(),
      });
    });
    const fresh = t.graph;
    assertEquals((await fresh.bob('/players/1')).player.positionMs, 700000);
    assertEquals((await position(fresh.alice, id)).isPlayed, true);
    await fresh.bob('/players/1/play', 'POST', {});
    assertEquals((await fresh.alice('/players/1')).player.positionMs, 700000);
    await fresh.bob('/players/1/seek', 'POST', { positionMs: 710000 });
    await fresh.bob('/players/1/pause', 'POST', {});
    await fresh.f.podcastProgress.drain();
    assertEquals((await position(fresh.alice, id)).positionMs, 710000);
    assertEquals((await position(fresh.bob, id)).positionMs, 1500000);
    await t.reopen(async (store) => {
      const saved = await store.playback.loadPlayerState(1);
      assertEquals([saved?.ownerUserId, saved?.positionMs], [aliceId, 710000]);
      assertEquals(
        (await store.podcastProgress.getMany(bobId, [id]))[id].positionMs,
        1500000,
      );
    });
    assertEquals((await t.graph.bob('/players/1')).player.positionMs, 710000);
  } finally {
    await t.close();
  }
});

test('paused current removal selects the remover bookmark and later Play keeps it', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, f } = t.graph, [one, two] = t.ids;
    await alice(progressPath(two), 'PUT', { positionMs: 300000 });
    await bob(progressPath(two), 'PUT', { positionMs: 1500000 });
    const { items } = await add(alice, [one, two]);
    t.advance(1234);
    await alice('/players/1/pause', 'POST', {});
    await bob(`/players/1/queue/items/${items[0].entryId}`, 'DELETE');
    const playback = t.players.get(1);
    assertEquals(playback.playerView().state, 'pause');
    assertEquals((await bob('/players/1')).player.current.episode.id, two);
    assertEquals((await bob('/players/1')).player.positionMs, 1500000);
    await bob(progressPath(two), 'PUT', { positionMs: 900000 });
    await alice('/players/1/play', 'POST', {});
    const view = playback.playerView();
    assertEquals(
      playback.openSource(view.current!.id, view.generation)?.startMs,
      1500000,
    );
    await alice('/players/1/seek', 'POST', { positionMs: 1600000 });
    await alice('/players/1/pause', 'POST', {});
    await f.podcastProgress.drain();
    assertEquals((await position(alice, one)).positionMs, 1234);
    assertEquals((await position(alice, two)).positionMs, 300000);
    assertEquals((await position(bob, two)).positionMs, 1600000);
  } finally {
    await t.close();
  }
});

test('active HTTP clear, current removal and replacement save the outgoing occurrence', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, f } = t.graph, [one, two] = t.ids;
    await alice(progressPath(one), 'PUT', { positionMs: 10000 });
    await bob(progressPath(two), 'PUT', { positionMs: 20000 });
    await add(alice, [one, two]);
    t.advance(1111);
    await bob('/players/1/queue', 'DELETE');
    await f.podcastProgress.drain();
    assertEquals((await position(alice, one)).positionMs, 11111);
    const { items } = await add(bob, [one, two]);
    t.advance(2222);
    await alice(`/players/1/queue/items/${items[0].entryId}`, 'DELETE');
    await f.podcastProgress.drain();
    assertEquals((await position(bob, one)).positionMs, 2222);
    assertEquals((await alice('/players/1')).player.current.episode.id, two);
    t.advance(3333);
    await add(alice, [one]);
    await f.podcastProgress.drain();
    assertEquals((await position(alice, two)).positionMs, 3333);
    assertEquals((await position(bob, two)).positionMs, 20000);
    assertEquals((await bob('/players/1')).player.positionMs, 11111);
    t.advance(4444);
    await bob('/players/1/queue', 'DELETE');
    await f.podcastProgress.drain();
    assertEquals((await position(alice, one)).positionMs, 15555);
  } finally {
    await t.close();
  }
});

const pcm = (wav: Uint8Array, startMs = 0) =>
  wav.subarray(44 + Number(pcmOrigin({ startMs })) * 4);

for (const writer of ['PUT', 'cross-player capture'] as const) {
  for (const admitted of [false, true]) {
    test(`native dependency ${writer} replaces stale future (admitted=${admitted}) with storage held`, async () => {
      const prepared = Promise.withResolvers<PlaybackSource>();
      const accepted = Promise.withResolvers<void>();
      const releaseReader = Promise.withResolvers<void>();
      const releaseStore = Promise.withResolvers<void>();
      const enteredStore = Promise.withResolvers<void>();
      const publish = Promise.withResolvers<void>();
      const secondSpeaker = Promise.withResolvers<void>();
      const starts: {
        episodeId: string;
        source: PlaybackSource;
        startMs: number;
      }[] = [];
      function observeSource(episodeId: string, source: PlaybackSource) {
        if (!starts.some((start) => start.source === source)) {
          starts.push({ episodeId, source, startMs: source.startMs });
        }
      }
      const t = await episodeFixture([4410, 4410], [
        44100 * 3 + 77,
        44100 * 2 + 99,
      ], {
        // However late the change comes: player 1 stays on its first episode
        // after the sound has ended, and player 2 where the seek put it.
        completionPublication: () => publish.promise,
        beforeRecordReply: (receiver) =>
          receiver === 2 ? secondSpeaker.promise : Promise.resolve(),
      });
      let writing: Promise<unknown> | undefined;
      try {
        const { alice, bob } = await people(t.f.server.f);
        const [one, two] = t.episodes;
        const { podcastProgress, store } = t.f.server.f;
        await alice(progressPath(one.id), 'PUT', { positionMs: 100 });
        await alice(progressPath(two.id), 'PUT', { positionMs: 300 });
        await bob(progressPath(two.id), 'PUT', { positionMs: 1500 });
        let latest = 900;
        if (writer === 'cross-player capture') {
          await add(alice, [two.id], 2, false);
          await alice('/players/2/play', 'POST', {});
          await bob('/players/2/seek', 'POST', { positionMs: 900 });
          await bob('/players/2/pause', 'POST', {});
          await podcastProgress.drain();
          latest = t.f.players.get(2).playerView().itemProgressMs;
          await alice(progressPath(two.id), 'PUT', { positionMs: 300 });
        }
        const playback = t.f.players.get(1);
        const prepare = playback.prepareNextSource;
        const open = playback.openSource;
        const sourceAccepted = playback.sourceAccepted;
        playback.openSource = function observeCurrent(entryId, generation) {
          const source = open(entryId, generation);
          if (source) observeSource(one.id, source);
          return source;
        };
        let stale: PlaybackSource | undefined;
        playback.prepareNextSource = async function observePreparation(after) {
          const next = await prepare(after);
          if (
            next.status === 'read' &&
            next.read.entry.reference.kind === 'episode'
          ) {
            observeSource(next.read.entry.reference.id, next.read.source);
          }
          if (next.status === 'read' && !stale) {
            stale = next.read.source;
            prepared.resolve(stale);
            if (!admitted) await releaseReader.promise;
          }
          return next;
        };
        playback.sourceAccepted = function observeAdmission(source, frames) {
          const result = sourceAccepted(source, frames);
          if (result && source === stale) accepted.resolve();
          return result;
        };
        const { items } = await add(alice, [one.id, two.id]);
        const future = await prepared.promise;
        assertEquals(future.startMs, 300);
        if (admitted) await accepted.promise;
        const revision = playback.queueView().version;
        assertEquals(t.state().current?.id, Number(items[0].entryId));
        const current = playback.sourcePlanView().playing!;
        const context = playback.preparationState(current).context;
        await bob(progressPath(two.id), 'PUT', { positionMs: 1200 });
        assertEquals(playback.preparationState(current).context, context);
        assert(
          !future.signal.aborted,
          'other person cannot invalidate this reader',
        );
        const set = store.podcastProgress.set;
        store.podcastProgress.set = async function holdProgress(...args) {
          enteredStore.resolve();
          await releaseStore.promise;
          return await set(...args);
        };
        if (writer === 'PUT') {
          writing = alice(progressPath(two.id), 'PUT', { positionMs: 900 });
        } else {
          // A second stop alone is inert now: explicitly seek again to supply
          // fresh movement after the newer private PUT, then capture its cutoff.
          await bob('/players/2/seek', 'POST', { positionMs: latest });
          await bob('/players/2/stop', 'POST', {});
          latest = await podcastProgress.resumePosition(
            t.f.server.f.admin.id,
            two.id,
          );
        }
        await enteredStore.promise;
        assert(
          future.signal.aborted,
          'accepted change cancels before storage release',
        );
        releaseReader.resolve();
        assertEquals(playback.queueView().version, revision);
        assertEquals(t.state().current?.id, Number(items[0].entryId));
        assertEquals(t.state().state, 'play');
        publish.resolve();
        await t.stopped();
        assert(
          starts.some((s) => s.episodeId === two.id && s.startMs === latest),
          JSON.stringify(
            starts.map(({ episodeId, startMs }) => ({ episodeId, startMs })),
          ),
        );
        const aStarts = starts.filter((s) => s.episodeId === one.id);
        assertEquals(aStarts.length, admitted ? 2 : 1);
        if (admitted) {
          const trace = t.f.traces.findLast((trace) => trace.cutoffs.length)!;
          assertEquals(trace.cutoffs.length, 1);
          const cutoff = trace.cutoffs[0].progress!;
          assertEquals(
            aStarts[1].startMs,
            100 + Number(cutoff.sourceFrames * 1000n / 44100n),
          );
          // What sounded before the change does not count below.
          const { epochs } = trace.audio;
          epochs.splice(
            0,
            epochs.findLastIndex(({ id }) => id <= trace.cutoffs[0].epoch) + 1,
          );
        }
        exact(
          t.played(),
          joined(
            pcm(t.audio[0], aStarts.at(-1)!.startMs),
            pcm(t.audio[1], latest),
          ),
        );
        // All sound completed while progress storage remained blocked.
        assertEquals((await position(bob, two.id)).positionMs, 1200);
        releaseStore.resolve();
        await writing;
        await podcastProgress.drain();
        assertEquals((await position(alice, one.id)).isPlayed, true);
        assertEquals((await position(alice, two.id)).isPlayed, true);
        assertEquals(await position(bob, one.id), null);
      } finally {
        publish.resolve();
        secondSpeaker.resolve();
        releaseReader.resolve();
        releaseStore.resolve();
        await writing;
        await t.close();
      }
    });
  }
}

function joined(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

test('native receiver resumes HTTP offsets on first and natural unknown-length successor', async () => {
  const t = await episodeFixture([4410, 4410], [88200 + 77, 88200 + 99]);
  try {
    const { alice, bob } = await people(t.f.server.f);
    const [one, two] = t.episodes;
    await rawSql(t.f.server.f.store).run(
      `UPDATE podcast_episodes SET duration=NULL WHERE id='${two.id}'`,
    );
    await alice(progressPath(one.id), 'PUT', { positionMs: 500 });
    await alice(progressPath(two.id), 'PUT', { positionMs: 750 });
    await bob(progressPath(two.id), 'PUT', { positionMs: 1000 });
    await add(alice, [one.id, two.id]);
    await t.stopped();
    exact(t.played(), joined(pcm(t.audio[0], 500), pcm(t.audio[1], 750)));
    await t.f.server.f.podcastProgress.drain();
    assertEquals((await position(alice, one.id)).isPlayed, true);
    assertEquals((await position(alice, two.id)).isPlayed, true);
    assertEquals((await position(bob, two.id)).positionMs, 1000);
  } finally {
    await t.close();
  }
});

test('native disk graph reopen keeps Alice owner and receiver offset despite a played private row', async () => {
  const t = await episodeFixture([4410, 4410], [44100 * 4]);
  try {
    const { alice, bob, aliceId } = await people(t.f.server.f);
    const [episode] = t.episodes;
    await alice(progressPath(episode.id), 'PUT', { positionMs: 500 });
    await bob(progressPath(episode.id), 'PUT', { positionMs: 1000 });
    await add(alice, [episode.id]);
    await until(() => t.state().itemProgressMs > 700);
    await bob('/players/1/pause', 'POST', {});
    const live = (await bob('/players/1')).player.positionMs;
    assert(live >= 700 && live < 4000);
    await t.f.restart(async (store) => {
      const saved = await store.playback.loadPlayerState(1);
      assertEquals([saved?.ownerUserId, saved?.positionMs], [aliceId, live]);
      await store.podcastProgress.set(aliceId, episode.id, {
        positionMs: 3500,
        isPlayed: true,
        changedAtMs: Date.now(),
      });
    });
    const fresh = await people(t.f.server.f);
    assertEquals((await fresh.bob('/players/1')).player.positionMs, live);
    assertEquals((await position(fresh.alice, episode.id)).isPlayed, true);
    await fresh.bob('/players/1/play', 'POST', {});
    await t.stopped();
    exact(t.played(), pcm(t.audio[0], live));
    await t.f.server.f.podcastProgress.drain();
    assertEquals((await position(fresh.alice, episode.id)).isPlayed, true);
    assert((await position(fresh.alice, episode.id)).positionMs > live);
    assertEquals((await position(fresh.bob, episode.id)).positionMs, 1000);
  } finally {
    await t.close();
  }
});

for (const unknown of [false, true]) {
  test(`native natural boundary and successor outrun held progress storage (unknown=${unknown})`, async () => {
    const completed = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    const writeEntered = Promise.withResolvers<void>();
    const writeReleased = Promise.withResolvers<void>();
    let released = false;
    const t = await episodeFixture([4410, 4410], [44100 + 77, 44100 + 99], {
      completionPublication() {
        completed.resolve();
        return publish.promise;
      },
    });
    try {
      const { alice, bob } = await people(t.f.server.f);
      const [one, two] = t.episodes;
      const { store, podcastProgress } = t.f.server.f;
      if (unknown) {
        await rawSql(store).run(
          `UPDATE podcast_episodes SET duration=NULL WHERE id='${one.id}'`,
        );
      }
      await alice(progressPath(one.id), 'PUT', { positionMs: 100 });
      await alice(progressPath(two.id), 'PUT', { positionMs: 200 });
      const set = store.podcastProgress.set;
      store.podcastProgress.set = async (...args) => {
        writeEntered.resolve();
        await writeReleased.promise;
        return await set(...args);
      };
      await add(alice, [one.id, two.id]);
      await completed.promise;
      assert(t.f.traces.some((trace) => trace.seals.length > 0));
      assert(
        t.f.traces.some((trace) =>
          trace.completions.some((receipt) => receipt.status === 'complete')
        ),
      );
      // Decoding/sealing and a native receipt precede core's accepted boundary.
      await podcastProgress.drain();
      assertEquals((await position(alice, one.id)).isPlayed, false);
      assertEquals(t.state().current?.reference, one);
      publish.resolve();
      await writeEntered.promise;
      await t.stopped();
      assertEquals(
        released,
        false,
        'transport finished before storage release',
      );
      exact(t.played(), joined(pcm(t.audio[0], 100), pcm(t.audio[1], 200)));
      assertEquals((await position(alice, one.id)).isPlayed, false);
      assertEquals(await position(bob, one.id), null);
      released = true;
      writeReleased.resolve();
      await podcastProgress.drain();
      assertEquals((await position(alice, one.id)).isPlayed, true);
      assertEquals((await position(alice, two.id)).isPlayed, true);
    } finally {
      publish.resolve();
      writeReleased.resolve();
      await t.close();
    }
  });
}

for (const deleted of ['user', 'channel'] as const) {
  test(`late player capture cannot resurrect a deleted ${deleted}`, async () => {
    const t = await controlFixture();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    try {
      const { alice, bob, f, bobId } = t.graph, [id] = t.ids;
      await bob(progressPath(id), 'PUT', { positionMs: 1500000 });
      await add(bob, [id]);
      t.advance(1234);
      const set = f.store.podcastProgress.set;
      f.store.podcastProgress.set = async (...args) => {
        entered.resolve();
        await release.promise;
        return await set(...args);
      };
      await alice('/players/1/pause', 'POST', {});
      await entered.promise;
      await alice(
        deleted === 'user'
          ? `/admin/users/${bobId}`
          : `/podcasts/${t.channel.id}`,
        'DELETE',
      );
      release.resolve();
      await f.podcastProgress.drain();
      assertEquals(await f.store.podcastProgress.getMany(bobId, [id]), {});
      // Fresh explicit movement on the still-current occurrence must also be
      // rejected after deletion, not merely skipped as an already-saved stop.
      await alice('/players/1/seek', 'POST', { positionMs: 2000 });
      await alice('/players/1/stop', 'POST', {});
      await f.podcastProgress.drain();
      assertEquals(await f.store.podcastProgress.getMany(bobId, [id]), {});
      assertEquals(
        await rawSql(f.store).all('SELECT * FROM podcast_progress'),
        [],
      );
    } finally {
      release.resolve();
      await t.close();
    }
  });
}

type EventFrame = {
  type: string;
  events?: Record<string, { ids: string[] | '*'; aspects: string[] }>;
};

function eventSocket(f: Api, credential: string) {
  const ws = new WebSocket(
    `${f.origin.replace('http:', 'ws:')}/api/v1/events`,
    {
      headers: { Authorization: `Bearer ${credential}`, Origin: f.origin },
    },
  );
  const frames: EventFrame[] = [], waiters = new Set<() => void>();
  ws.onmessage = ({ data }) => {
    frames.push(JSON.parse(String(data)));
    for (const changed of waiters) changed();
  };
  function wait(predicate: () => boolean) {
    if (predicate()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        waiters.delete(changed);
        reject(new Error('private player event outcome timeout'));
      }, 10000);
      function changed() {
        if (!predicate()) return;
        clearTimeout(timeout);
        waiters.delete(changed);
        resolve();
      }
      waiters.add(changed);
    });
  }
  return {
    frames,
    wait,
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = new Promise<void>((resolve) =>
        ws.addEventListener('close', () => resolve(), { once: true })
      );
      ws.close();
      await closed;
    },
  };
}

test('player-originated save reaches only owner WebSockets and private reads', async () => {
  const t = await controlFixture();
  const { f, alice, bob, aliceCredential, bobCredential } = t.graph;
  const sockets = [
    aliceCredential,
    (await f.login('bearer')).credential,
    bobCredential,
  ].map((credential) => eventSocket(f, credential));
  try {
    const [id] = t.ids;
    await Promise.all(
      sockets.map((s) =>
        s.wait(() => s.frames.some((frame) => frame.type === 'hello'))
      ),
    );
    await add(alice, [id]);
    t.advance(1234);
    await bob('/players/1/pause', 'POST', {});
    await f.podcastProgress.drain();
    const marker = crypto.randomUUID();
    f.notify.emit(['players'], { players: [marker] }, 'all');
    await Promise.all(
      sockets.map((s) =>
        s.wait(() =>
          s.frames.some((frame) => frame.events?.players?.ids.includes(marker))
        )
      ),
    );
    assertEquals(
      sockets.map((s) =>
        s.frames.flatMap((frame) => frame.events?.['podcast-progress'] ?? [])
      ),
      [
        [{ ids: [id], aspects: [] }],
        [{ ids: [id], aspects: [] }],
        [],
      ],
    );
    assertEquals((await position(alice, id)).positionMs, 1234);
    assertEquals(await position(bob, id), null);
    const a = await f.get(`/api/v1${episodePath(id)}`, aliceCredential);
    const b = await f.get(`/api/v1${episodePath(id)}`, bobCredential, {
      'If-None-Match': a.headers.get('etag')!,
    });
    assertEquals(b.status, 200);
    assertEquals(b.headers.get('cache-control'), 'private, no-cache');
    assertEquals(b.headers.get('vary'), 'Cookie, Authorization');
    assertEquals((await b.json()).episode.progress, null);
    await a.body?.cancel();
  } finally {
    await Promise.all(sockets.map((s) => s.close()));
    await t.close();
  }
});

test('shutdown saves playing owner and offset before canonical progress/store close', async () => {
  const t = await controlFixture();
  try {
    const { alice, bob, aliceId } = t.graph, [id] = t.ids;
    await alice(progressPath(id), 'PUT', { positionMs: 600000 });
    await bob(progressPath(id), 'PUT', { positionMs: 1500000 });
    await add(alice, [id]);
    t.advance(4321);
    // Drive the existing player checkpoint explicitly, without waiting for its
    // one-second timer. It saves player state, not personal progress.
    t.players.get(1).checkpoint();
    assertEquals((await position(alice, id)).positionMs, 600000);
    await t.reopen(async (store) => {
      const saved = await store.playback.loadPlayerState(1);
      assertEquals(
        [saved?.state, saved?.ownerUserId, saved?.positionMs],
        ['play', aliceId, 604321],
      );
      assertEquals(
        (await store.podcastProgress.getMany(aliceId, [id]))[id].positionMs,
        604321,
      );
    });
    assertEquals((await t.graph.bob('/players/1')).player.positionMs, 604321);
    await t.graph.bob('/players/1/pause', 'POST', {});
    await t.graph.f.podcastProgress.drain();
    assertEquals((await position(t.graph.alice, id)).positionMs, 604321);
    assertEquals((await position(t.graph.bob, id)).positionMs, 1500000);
  } finally {
    await t.close();
  }
});
