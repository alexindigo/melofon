// tests/player-persistence.test.ts — restart transparency (plan
// restart-transparency): the queue, player state, and position survive a
// restart (drain, reopen, restore); auto-resume plays only inside the
// freshness window with the environment still matching, else pauses at the
// saved place; missing tracks drop and the current index remaps; the 1 Hz
// tick keeps position_ms current while playing and stops when paused.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { createLibrary, type SongRow } from '../src/library.ts';
import { createLogger, type Log } from '../src/logging.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createPersistence } from '../src/persistence.ts';
import {
  createOutputs,
  createPlayer,
  planRestore,
  shouldAutoResume,
} from '../src/player.ts';
import { createPlayback } from '../src/playback.ts';
import { songQueue, songResolver, stopped } from './helpers/queue.ts';
import { createQueueResolver } from '../src/queue-source.ts';

let songN = 0;
function song(durationMs: number | null = 180_000): SongRow {
  songN++;
  return {
    id: `hash-${songN}`,
    path: `/music/song-${songN}.mp3`,
    fileName: `song-${songN}`,
    libraryId: null,
    libraryPath: null,
    title: `Song ${songN}`,
    albumId: null,
    albumName: null,
    albumFolderName: null,
    artistId: null,
    artistName: 'Artist',
    track: songN,
    disc: 1,
    durationMs,
    size: 1,
    genre: null,
    year: null,
    firstSeenMs: null,
    isVideo: false,
    suffix: 'mp3',
    contentType: 'audio/mpeg',
  };
}

async function setup() {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-persist-' });
  const store = await openStore(dir);
  const db = store;
  const persistence = createPersistence(store);
  const player = createPlayer();
  const playback = createPlayback({
    player,
    nowPlaying: createNowPlaying(store),
    library: createLibrary(store),
    cfg: {},
    persistence,
  });
  return {
    dir,
    db,
    persistence,
    player,
    playback,
    close: async (keep = false) => {
      playback.close();
      await db.close();
      if (!keep) await Deno.remove(dir, { recursive: true });
    },
  };
}

/** Reopen the same data dir: a fresh db handle + store, like a restart. */
async function reopen(dir: string) {
  const store = await openStore(dir);
  const db = store;
  const persistence = createPersistence(store);
  return {
    db,
    persistence,
    close: async () => {
      await db.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('shouldAutoResume: fresh play resumes, anything else pauses', () => {
  const base = {
    savedState: 'play' as const,
    updatedAtMs: 10_000,
    nowMs: 12_000,
    maxAgeMs: 5_000,
    currentTrackPresent: true,
    selectedOutputPresent: true,
  };
  assertEquals(shouldAutoResume(base), true, 'fresh play resumes');
  assertEquals(
    shouldAutoResume({ ...base, nowMs: 16_001 }),
    false,
    'older than the window pauses',
  );
  assertEquals(
    shouldAutoResume({ ...base, nowMs: 4_999 }),
    false,
    'wall clock jumped (updated_at in the future) pauses',
  );
  assertEquals(
    shouldAutoResume({ ...base, currentTrackPresent: false }),
    false,
    'current track gone pauses',
  );
  assertEquals(
    shouldAutoResume({ ...base, selectedOutputPresent: false }),
    false,
    'no saved-selected output pauses',
  );
  assertEquals(
    shouldAutoResume({ ...base, savedState: 'pause' }),
    false,
    'a paused save stays paused',
  );
  assertEquals(
    shouldAutoResume({ ...base, savedState: 'stop' }),
    false,
    'a stopped save stays stopped',
  );
});

Deno.test('queue, state, and position survive a restart', async () => {
  const { dir, persistence, playback, close } = await setup();
  const songs = [song(), song(), song()];
  playback.queueAdd(songs, { play: true, playbackFromPosition: 1 });
  playback.seek({ positionMs: 4000 });
  playback.setRepeat('all');
  playback.setShuffle(true);
  const version = playback.queueView().version;
  await persistence.drain();
  await close(true); // keep the dir — the "restart" reopens it

  const restarted = await reopen(dir);
  try {
    assertEquals(
      await restarted.persistence.loadQueue(),
      {
        ...songQueue(songs.map((s) => s.id)),
        items: songQueue(songs.map((s) => s.id)).items.map((
          item,
          originalPos,
        ) => ({
          ...item,
          originalPos,
        })),
        version,
      },
      'queue ids in order',
    );
    const saved = await restarted.persistence.loadPlayerState();
    assert(saved !== null, 'state row persisted');
    assertEquals(saved.state, 'play');
    assertEquals(saved.currentIndex, 1);
    assert(saved.positionMs >= 4000, `position saved: ${saved.positionMs}`);
    assertEquals(saved.repeat, 'all');
    assertEquals(saved.shuffle, true);
    assertEquals(saved.consume, false);
    assert(
      Date.now() - saved.updatedAtMs < 10_000,
      `updated_at is fresh: ${saved.updatedAtMs}`,
    );

    // The boot path: rehydrate, decide (fresh + environment matches), load.
    const snapshot = await planRestore({
      queue: await restarted.persistence.loadQueue(),
      saved,
      resolve: songResolver((id) =>
        Promise.resolve(songs.find((s) => s.id === id) ?? null)
      ),
      nowMs: Date.now(),
      maxAgeMs: 300_000,
      selectedOutputPresent: true,
    });
    assert(snapshot !== null);
    assertEquals(snapshot.state, 'play', 'fresh save resumes play');
    assertEquals(snapshot.currentIndex, 1);
    assert(snapshot.positionMs >= 4000);

    const player2 = createPlayer();
    player2.restore(snapshot);
    const status = player2.status();
    assertEquals(status.state, 'play');
    assertEquals(status.current?.reference, { kind: 'song', id: songs[1].id });
    assert(status.itemProgressMs >= 4000);
    assertEquals(status.repeat, 'all');
    assertEquals(status.shuffle, true);
    assertEquals(
      player2.queue().items.map((e) =>
        e.reference.kind === 'song' ? e.reference.id : null
      ),
      songs.map((s) => s.id),
    );
  } finally {
    await restarted.close();
  }
});

for (const method of ['melofon', 'random'] as const) {
  Deno.test(`shuffle restart preserves the ${method} round or buffered picks and history`, async () => {
    const t = await setup();
    const tracks = [song(), song(), song(), song()];
    let closed = false;
    try {
      t.player.configureShuffle({ method, reshuffleOnAdd: false });
      await t.playback.queueAdd(tracks);
      await t.playback.play();
      await t.playback.setShuffle(true);
      await t.playback.next();
      await t.playback.next();
      await t.persistence.drain();
      const before = t.player.queueSnapshot();
      if (method === 'melofon') await t.playback.previous();
      await t.persistence.drain();
      const history = t.player.shuffleSnapshot();
      const current = t.player.status().current?.id;
      const expectedNext = t.player.successorPlan('natural').entryId;
      await t.close(true);
      closed = true;
      const reopened = await reopen(t.dir);
      try {
        const queue = await reopened.persistence.loadQueue();
        const saved = await reopened.persistence.loadPlayerState();
        assert(saved);
        assertEquals(queue, before);
        assertEquals(saved.randomUpcoming, history.randomUpcoming);
        assertEquals(saved.shuffleHistory, history.shuffleHistory);
        assertEquals(saved.shuffleHistoryCursor, history.shuffleHistoryCursor);
        const snapshot = await planRestore({
          queue,
          saved,
          resolve: songResolver((id) =>
            Promise.resolve(tracks.find((track) => track.id === id) ?? null)
          ),
          nowMs: saved.updatedAtMs,
          maxAgeMs: 0,
          selectedOutputPresent: false,
        });
        assert(snapshot);
        const player = createPlayer({
          shuffleSettings: { method, reshuffleOnAdd: false },
        });
        player.restore(snapshot);
        assertEquals(player.shuffleSnapshot(), history);
        assertEquals(player.queueSnapshot(), before);
        assertEquals(player.status().current?.id, current);
        assertEquals(player.successorPlan('natural').entryId, expectedNext);
        if (method === 'random') {
          assertEquals(history.shuffleHistory?.length, 3);
          player.previous();
          assertEquals(
            player.status().current?.id,
            history.shuffleHistory?.at(-2),
          );
        } else {
          assertEquals(history.shuffleHistoryCursor, 1);
          player.setShuffle(false);
          t.player.setShuffle(false);
          assertEquals(
            player.queueSnapshot().items,
            t.player.queueSnapshot().items,
          );
        }
      } finally {
        await reopened.close();
      }
    } finally {
      if (!closed) await t.close();
    }
  });
}

Deno.test('core previous always goes back, restart preserves play/pause and stop keeps the bookmark', async () => {
  const { playback, persistence, close } = await setup();
  try {
    const entries = await playback.queueAdd([song(), song()], {
      play: true,
      playbackFromPosition: 1,
    });
    await playback.seek({ positionMs: 4000 });
    await playback.previous();
    assertEquals(playback.playerView().current?.id, entries[0].id);
    await playback.seek({ positionMs: 4000 });
    await playback.restart();
    assertEquals(playback.playerView().current?.id, entries[0].id);
    assertEquals(playback.playerView().state, 'play');
    assert(playback.playerView().itemProgressMs < 1000);
    await playback.seek({ positionMs: 4000 });
    playback.pause();
    await playback.restart();
    assertEquals(playback.playerView().state, 'pause');
    assertEquals(playback.playerView().itemProgressMs, 0);
    assertEquals(playback.lastCommand()?.kind, 'restart');
    await playback.play();
    await playback.seek({ positionMs: 5000 });
    playback.stop();
    const view = playback.playerView();
    assertEquals(view.state, 'pause');
    assertEquals(view.current?.id, entries[0].id);
    assert(view.itemProgressMs >= 5000);
    assertEquals(playback.lastCommand()?.intent, 'stop');
    await persistence.drain();
    const saved = await persistence.loadPlayerState();
    assertEquals(saved?.state, 'pause');
    assertEquals(saved?.positionMs, view.itemProgressMs);
    await playback.play();
    assert(playback.playerView().itemProgressMs >= view.itemProgressMs);
    await playback.previous(); // first song restarts, never falls out of the queue
    assertEquals(playback.playerView().current?.id, entries[0].id);
    assert(playback.playerView().itemProgressMs < 1000);
    playback.queueClear();
    await playback.restart();
    assertEquals(playback.playerView().state, 'stop');
    assertEquals(playback.playerView().current, null);
    await persistence.drain();
  } finally {
    await close();
  }
});

Deno.test('a stale save restores paused at the saved place', async () => {
  const { dir, persistence, playback, close } = await setup();
  const songs = [song(), song()];
  playback.queueAdd(songs, { play: true });
  playback.seek({ positionMs: 5000 });
  await persistence.drain();
  await close(true);

  const restarted = await reopen(dir);
  try {
    const saved = await restarted.persistence.loadPlayerState();
    assert(saved !== null);
    const snapshot = await planRestore({
      queue: await restarted.persistence.loadQueue(),
      saved,
      resolve: songResolver((id) =>
        Promise.resolve(songs.find((s) => s.id === id) ?? null)
      ),
      // Past the 300 s freshness window: the save is stale.
      nowMs: saved.updatedAtMs + 301_000,
      maxAgeMs: 300_000,
      selectedOutputPresent: true,
    });
    assert(snapshot !== null);
    assertEquals(snapshot.state, 'pause', 'stale save pauses, never plays');
    assert(snapshot.positionMs >= 5000, 'the place is kept');

    const player2 = createPlayer();
    player2.restore(snapshot);
    const status = player2.status();
    assertEquals(status.state, 'pause');
    const frozen = status.itemProgressMs;
    assert(frozen >= 5000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assertEquals(player2.status().itemProgressMs, frozen, 'paused stays put');
  } finally {
    await restarted.close();
  }
});

Deno.test('Shuffle Previous returns to the last visit when restore replaces the current occurrence', async () => {
  const [a, b, c, d] = [song(), song(), song(), song()];
  const snapshot = await planRestore({
    queue: songQueue([a.id, b.id, c.id, d.id]),
    saved: {
      ...stopped,
      state: 'pause',
      currentIndex: 2,
      shuffle: true,
      shuffleHistory: [1, 3, 2],
      shuffleHistoryCursor: 1,
      updatedAtMs: 0,
    },
    resolve: songResolver((id) =>
      Promise.resolve([a, b, d].find((s) => s.id === id) ?? null)
    ),
    nowMs: 0,
    maxAgeMs: 300_000,
    selectedOutputPresent: true,
  });
  assert(snapshot !== null);
  const player = createPlayer({
    shuffleSettings: { method: 'melofon', reshuffleOnAdd: false },
  });
  player.restore(snapshot);
  assertEquals(player.status().current?.id, 4);
  player.previous();
  assertEquals(player.status().current?.id, 1);
});

Deno.test('missing tracks drop with a warn and the current index remaps', async () => {
  const songs = [song(), song(), song(), song()];
  const [a, b, c, d] = songs;
  const saved = {
    state: 'play' as const,
    currentIndex: 2, // song c
    positionMs: 7000,
    repeat: 'off' as const,
    shuffle: false,
    consume: false,
    updatedAtMs: Date.now(),
  };
  const warns: string[] = [];
  const restoreWith = (present: SongRow[]) =>
    planRestore({
      queue: songQueue(songs.map((s) => s.id)),
      saved,
      resolve: songResolver((id) =>
        Promise.resolve(present.find((s) => s.id === id) ?? null)
      ),
      nowMs: Date.now(),
      maxAgeMs: 300_000,
      selectedOutputPresent: true,
      log: {
        event: (event, facts) => {
          if (event === 'restore_missing') {
            warns.push((facts as { track: string }).track);
          }
        },
      },
    });

  // b dropped: c shifts from index 2 to 1, position preserved, still plays.
  const shifted = await restoreWith([a, c, d]);
  assert(shifted !== null);
  assertEquals(
    shifted.queue.map((s) => 'reference' in s ? s.reference : null),
    [a, c, d].map((s) => ({ kind: 'song' as const, id: s.id })),
  );
  assertEquals(shifted.currentIndex, 1);
  assertEquals(shifted.positionMs, 7000);
  assertEquals(shifted.state, 'play');
  assertEquals(warns.length, 1);
  assert(warns[0].includes(b.id), `warn names the dropped track: ${warns}`);

  // The current track itself dropped: the entry that shifted into its
  // place is current, position 0, and play never auto-resumes.
  const currentGone = await restoreWith([a, c, d].filter((s) => s !== c));
  assert(currentGone !== null);
  assertEquals(
    currentGone.queue.map((s) => 'reference' in s ? s.reference : null),
    [a, d].map((s) => ({ kind: 'song' as const, id: s.id })),
  );
  assertEquals(currentGone.currentIndex, 1, 'd lands where c was');
  assertEquals(currentGone.positionMs, 0, 'a different song has no place');
  assertEquals(currentGone.state, 'pause');

  // Nothing persisted at all: nothing to restore.
  const nothing = await planRestore({
    queue: songQueue([]),
    saved: null,
    resolve: () => Promise.resolve(null),
    nowMs: Date.now(),
    maxAgeMs: 300_000,
    selectedOutputPresent: false,
  });
  assertEquals(nothing, null);
});

Deno.test('queue mutations rewrite server_queue (insert order, clear)', async () => {
  const { persistence, playback, close } = await setup();
  try {
    const [a, b, c] = [song(), song(), song()];
    playback.queueAdd([a, b]);
    playback.queueAdd([c], { position: 0 });
    await persistence.drain();
    assertEquals(
      (await persistence.loadQueue()).items.map((e) => e.reference),
      [c, a, b].map((s) => ({ kind: 'song' as const, id: s.id })),
    );

    playback.queueClear();
    await persistence.drain();
    assertEquals((await persistence.loadQueue()).items, []);
    const saved = await persistence.loadPlayerState();
    assert(saved !== null);
    assertEquals(saved.state, 'stop', 'the clear also stopped the engine');
    assertEquals(saved.currentIndex, null);
  } finally {
    await close();
  }
});

Deno.test('the 1 Hz tick keeps position_ms current while playing only', async () => {
  const { persistence, playback, close } = await setup();
  try {
    playback.queueAdd([song(180_000)], { play: true });
    await persistence.drain();
    const first = await persistence.loadPlayerState();
    assert(first !== null);
    assert(first.positionMs < 1000, `starts near zero: ${first.positionMs}`);

    // One tick lands within ~1 s of play and carries the live position.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    await persistence.drain();
    const ticked = await persistence.loadPlayerState();
    assert(ticked !== null);
    assert(
      ticked.positionMs >= 800,
      `the tick persisted ~1 s of play: ${ticked.positionMs}`,
    );
    assert(ticked.updatedAtMs > first.updatedAtMs, 'updated_at bumped');

    // Paused: the tick is off, the saved position freezes.
    playback.pause();
    await persistence.drain();
    const paused = await persistence.loadPlayerState();
    assert(paused !== null);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await persistence.drain();
    const still = await persistence.loadPlayerState();
    assert(still !== null);
    assertEquals(still.positionMs, paused.positionMs, 'no tick while paused');
  } finally {
    await close();
  }
});

Deno.test('output selection and volume survive a restart', async () => {
  const { dir, persistence, close } = await setup();
  const outputs = createOutputs({ persistence });
  outputs.register({
    id: '111',
    name: 'arbat',
    type: 'AirPlay',
    selected: false,
    volume: 100,
    host: '192.168.1.50',
    port: 7000,
  });
  outputs.register({
    id: '222',
    name: 'kitchen',
    type: 'AirPlay',
    selected: false,
    volume: 100,
  });
  await outputs.adopt('111');
  await outputs.adopt('222');
  outputs.update('111', { selected: true, volume: 42 });
  outputs.toggle('222');
  await persistence.drain();
  await close(true); // keep the dir — the "restart" reopens it

  const restarted = await reopen(dir);
  try {
    const rows = await restarted.persistence.loadOutputs();
    assertEquals(rows.length, 2);
    const arbat = rows.find((r) => r.id === '111')!;
    assertEquals(arbat, {
      id: '111',
      host: '192.168.1.50',
      port: 7000,
      name: 'arbat',
      type: 'AirPlay',
      selected: true,
      volume: 42,
      connectionStrategy: 'melofon',
    });
    const kitchen = rows.find((r) => r.id === '222')!;
    assertEquals(kitchen.selected, true, 'the toggle persisted');
    assertEquals(kitchen.host, undefined, 'no host on a hand-added row');

    // The write-through cache serves discovery's saved-state lookups.
    assertEquals(restarted.persistence.savedOutput('111')?.volume, 42);
    assertEquals(restarted.persistence.savedOutput('999'), undefined);

    // The boot path: re-register the persisted remotes, saved state intact.
    const outputs2 = createOutputs();
    for (const row of rows) {
      if (row.host === undefined) continue;
      outputs2.register({
        id: row.id,
        name: row.name,
        type: row.type,
        selected: row.selected,
        volume: row.volume,
        host: row.host,
        ...(row.port === undefined ? {} : { port: row.port }),
      });
    }
    const restored = outputs2.get('111')!;
    assertEquals(restored.selected, true);
    assertEquals(restored.volume, 42);
    assertEquals(restored.host, '192.168.1.50');
    assertEquals(outputs2.list().length, 1, 'hostless rows stay out');
  } finally {
    await restarted.close();
  }
});

Deno.test('output model identity survives a restart; legacy rows read unknown', async () => {
  const { dir, db, persistence, close } = await setup();
  // Simulate a pre-change database: output_state without the model column,
  // one legacy row written under it. The migration (run at every openDb)
  // re-adds the column idempotently.
  await rawSql(db).run('ALTER TABLE output_state DROP COLUMN model');
  await rawSql(db).run(
    'INSERT INTO output_state (id, host, port, name, type, player_id, volume, adopted) ' +
      "VALUES ('legacy', '10.4.10.200', 7000, 'old-atv', 'AirPlay', NULL, 100, true)",
  );
  await rawSql(db).run(
    'ALTER TABLE output_state ADD COLUMN IF NOT EXISTS model VARCHAR',
  );

  const outputs = createOutputs({ persistence });
  outputs.register({
    id: '111',
    name: 'arbat',
    type: 'AirPlay',
    selected: true,
    volume: 42,
    host: '10.4.10.106',
    port: 7000,
    model: 'AppleTV3,1',
  });
  await outputs.adopt('111');
  await persistence.drain();
  await close(true); // keep the dir — the "restart" reopens it

  const restarted = await reopen(dir);
  try {
    const rows = await restarted.persistence.loadOutputs();
    const arbat = rows.find((r) => r.id === '111')!;
    assertEquals(arbat.model, 'AppleTV3,1', 'the model survives the reopen');
    assertEquals(arbat.selected, true);
    assertEquals(arbat.volume, 42);
    const legacy = rows.find((r) => r.id === 'legacy')!;
    assert(!('model' in legacy), 'a legacy row reads as unknown model');
    assertEquals(legacy.name, 'old-atv', 'legacy data intact');

    // The write-through cache carries model for discovery's saved lookups.
    assertEquals(
      restarted.persistence.savedOutput('111')?.model,
      'AppleTV3,1',
    );
    assertEquals(restarted.persistence.savedOutput('legacy')?.model, undefined);

    // The boot restore path re-registers the row with its identity intact.
    const outputs2 = createOutputs();
    outputs2.register({
      id: arbat.id,
      name: arbat.name,
      type: arbat.type,
      selected: arbat.selected,
      volume: arbat.volume,
      host: arbat.host,
      ...(arbat.port === undefined ? {} : { port: arbat.port }),
      ...(arbat.model === undefined ? {} : { model: arbat.model }),
    });
    assertEquals(outputs2.get('111')!.model, 'AppleTV3,1');
  } finally {
    await restarted.close();
  }
});

Deno.test('unregister keeps the persisted row (last-seen state)', async () => {
  const { persistence, close } = await setup();
  try {
    const outputs = createOutputs({ persistence });
    outputs.register({
      id: '111',
      name: 'arbat',
      type: 'AirPlay',
      selected: false,
      volume: 100,
      host: '192.168.1.50',
      port: 7000,
    });
    await outputs.adopt('111');
    outputs.update('111', { selected: true, volume: 42 });
    assertEquals(outputs.unregister('111'), true, 'mDNS down unregisters');
    await persistence.drain();

    const rows = await persistence.loadOutputs();
    assertEquals(rows.length, 1, 'the row survives the unregister');
    assertEquals(rows[0].selected, true, 'last-seen user state');
    assertEquals(rows[0].volume, 42);
  } finally {
    await close();
  }
});

Deno.test('a failed published save stays pending for retry; a broken logger is harmless', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-persist-' });
  const store = await openStore(dir);
  const db = store;
  const logger = createLogger({
    sinks: {
      stdout: () => {
        throw new Error('sink unavailable');
      },
      stderr: () => {
        throw new Error('sink unavailable');
      },
    },
  });
  const events: string[] = [];
  const log: Log = {
    event(id, facts) {
      events.push(id);
      logger.event(id, facts);
    },
  };
  const persistence = createPersistence(store, log);
  try {
    await db.close();
    persistence.saveQueue(songQueue(['a', 'b']), stopped);
    await assertRejects(() => persistence.drain());
    assertEquals(persistence.health(), { pendingWrites: 1 });
    assertEquals(events.filter((id) => id === 'persistence_failed').length, 2);
  } finally {
    await persistence.close().catch(() => {});
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('restore resolves station edits, drops deleted stations and never restores live titles or positions', async () => {
  const t = await setup();
  let reopened: Awaited<ReturnType<typeof reopen>> | undefined;
  try {
    const station = await t.db.radio.create({
      name: 'Edited',
      streamUrl: 'http://melofon.home/new',
      homePageUrl: null,
    });
    const queue = {
      items: [
        { id: 12, reference: { kind: 'station' as const, id: 'deleted' } },
        { id: 13, reference: { kind: 'station' as const, id: station.id } },
        {
          id: 14,
          reference: {
            kind: 'url' as const,
            url: 'http://melofon.home/audio?x=1#exact',
          },
        },
      ],
      nextId: 25,
      version: 9,
    };
    t.persistence.saveQueue(queue, {
      ...stopped,
      state: 'play',
      currentIndex: 1,
      positionMs: 99999,
    });
    await t.persistence.drain();
    await t.close(true);
    reopened = await reopen(t.dir);
    const resolve = createQueueResolver({
      getSong: () => Promise.resolve(null),
      getStation: reopened.db.radio.get,
    });
    const snapshot = await planRestore({
      queue: await reopened.persistence.loadQueue(),
      saved: await reopened.persistence.loadPlayerState(),
      resolve,
      nowMs: Date.now(),
      maxAgeMs: 300000,
      selectedOutputPresent: true,
    });
    assert(snapshot);
    assertEquals(snapshot.currentIndex, 0);
    assertEquals(
      snapshot.positionMs,
      0,
      'live restart begins at the live edge',
    );
    const player = createPlayer();
    const playback = createPlayback({
      player,
      nowPlaying: createNowPlaying(reopened.db),
      library: createLibrary(reopened.db),
      cfg: {},
      persistence: reopened.persistence,
    });
    try {
      await playback.restore(snapshot);
      const current = playback.playerView().current;
      assert(current?.facts.kind === 'web');
      assertEquals(current.id, 13);
      assertEquals(current.facts.title, 'Edited');
      assertEquals(current.facts.url, 'http://melofon.home/new');
      assertEquals(current.facts.streamTitle, null);
      assertEquals(current.facts.streamUrl, null);
      await reopened.persistence.drain();
      assertEquals(
        (await reopened.persistence.loadQueue()).items.map((e) => e.id),
        [13, 14],
      );
      assertEquals(
        (await reopened.persistence.loadPlayerState())?.currentIndex,
        0,
        'normalized references and bookmark saved together',
      );
      const appended = await playback.queueAdd([song()]);
      assertEquals(
        appended[0].id,
        25,
        'missing entries cannot rewind allocator',
      );
    } finally {
      await playback.close();
      await reopened.persistence.drain();
    }
  } finally {
    if (reopened) await reopened.close();
    else await t.close();
  }
});
