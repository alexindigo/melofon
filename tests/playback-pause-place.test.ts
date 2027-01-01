import { assert, assertEquals } from '@std/assert';
import {
  concurrentFixture,
  holdDecodedTails,
  until,
  wave,
} from './helpers/concurrent-playback.ts';
import { renderScheduledAudio } from './helpers/raop-scheduled-consumer.ts';
import { observeStates } from './helpers/observed-states.ts';
import { nativeHttpFixture } from './helpers/playback-native-http.ts';

for (
  const control of [
    'native pause',
    'native stop',
    'own pause',
    'own stop',
    'own toggle',
  ]
) {
  Deno.test({
    name:
      `pause place: ${control} and both public reads join adoption, not save or FLUSH`,
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const capture = Promise.withResolvers<void>();
      const flush = Promise.withResolvers<void>();
      const save = Promise.withResolvers<void>();
      const f = await nativeHttpFixture({
        pcm: wave(44100 * 10, 1000).subarray(44),
        persist: true,
        cutoffCapture: capture.promise,
        receiver: { beforeFlushReply: () => flush.promise },
      });
      try {
        await f.play();
        await until(() => f.playback.playerView().itemProgressMs > 100);
        await f.saved();
        let saveEntered = false;
        const { playback, players } = f.fixture.store;
        const observed = observeStates({ playback, players }, async (
          _id,
          { state },
          store,
        ) => {
          if (state === 'pause') {
            saveEntered = true;
            await save.promise;
          }
          await store();
        });
        playback.saveState = observed.playback.saveState;
        players.saveChanges = observed.players.saveChanges;
        const { credential } = await f.fixture.login('bearer');
        const [protocol, command] = control.split(' ');
        let commandDone = false;
        const pending = (protocol === 'own'
          ? f.own(`/player/${command}`, 'PUT')
          : f.fixture.json(
            `/api/v1/players/1/${command}`,
            'POST',
            {},
            credential,
          ).then(async (response) => {
            assertEquals(response.status, 204, await response.text());
          })).then(() =>
            commandDone = true
          );
        await until(() => f.capturedCutoffs.length === 1);
        const snapshot = f.playback.playerSnapshot;
        let reading = 0;
        f.playback.playerSnapshot = () => {
          reading++;
          return snapshot();
        };
        const ownRead = f.own('/player');
        const nativeRead = f.fixture.get('/api/v1/players/1', credential).then((
          r,
        ) => r.json());
        await until(() => reading === 2);
        assertEquals(commandDone, false);
        assertEquals(saveEntered, false);
        capture.resolve();
        await pending;
        const own = await ownRead, native = await nativeRead;
        const expected = Math.floor(
          Number(f.capturedCutoffs[0].progress.sourceFrames) * 1000 / 44100,
        );
        assertEquals(own.item_progress_ms, expected);
        assertEquals(native.player.positionMs, expected);
        await until(() => saveEntered);
        assertEquals(
          (await f.fixture.store.playback.loadPlayerState(1))!.state,
          'play',
        );
        if (command === 'stop') {
          assert(
            f.receiver.sessions[0].closedAtMs !== null,
            'Stop retires locally instead of waiting for the held FLUSH reply',
          );
        } else {
          assertEquals(
            f.cutoffs.length,
            0,
            'HTTP does not join the held FLUSH reply',
          );
        }
        save.resolve();
        assertEquals((await f.saved())!.positionMs, expected);
      } finally {
        capture.resolve();
        flush.resolve();
        save.resolve();
        await f.close();
      }
    },
  });
}

Deno.test({
  name:
    'pause place: a delayed first speaker cannot advance the seek origin or hold Pause',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const record = Promise.withResolvers<void>();
    let entered = false;
    const f = await nativeHttpFixture({
      pcm: wave(44100 * 10, 1000).subarray(44),
      persist: true,
      receiver: {
        beforeRecordReply: () => {
          entered = true;
          return record.promise;
        },
      },
    });
    try {
      await f.play(false);
      await f.own('/player/seek?position_ms=3000', 'PUT');
      await until(() => entered);
      await f.own('/player/pause', 'PUT');
      assertEquals((await f.own('/player')).item_progress_ms, 3000);
      assertEquals((await f.saved())!.positionMs, 3000);
      const replay = renderScheduledAudio(
        f.receiver.sessions[0],
        f.receiver.nowMs(),
      );
      assertEquals(replay.issues, []);
      assertEquals(
        replay.pcm.length,
        0,
        'independent receiver has presented no media past the origin',
      );
    } finally {
      record.resolve();
      await f.close();
    }
  },
});

Deno.test({
  name:
    'pause place: last-speaker response and public read join cutoff, never held storage',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const capture = Promise.withResolvers<void>();
    const progress = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    let holdProgress = false, progressHeld = false;
    const tails = holdDecodedTails({ 1: 44100, 2: 88200 });
    const f = await concurrentFixture([44100 * 3, 44100 * 3], {
      decodePcm: tails.decodePcm,
      cutoffCapture: () => capture.promise,
      beforeProgress: async () => {
        if (!holdProgress) return;
        progressHeld = true;
        await progress.promise;
      },
    });
    try {
      await f.initialize();
      await f.server.call('/players/1/speakers/2', 'DELETE');
      await Promise.all(
        [1, 2].map((id) => f.server.call(`/players/${id}/play`, 'POST', {})),
      );
      await until(() => f.players.get(1).playerView().itemProgressMs > 250);
      await f.persistence.drain();
      holdProgress = true;
      await until(() => progressHeld);
      const displayed = f.players.get(1).playerView().itemProgressMs;
      const receiver = f.receivers[0], session = receiver.sessions[0];
      const trace = f.traces.find((t) => t.ports.has(receiver.port))!;
      const scheduledPosition = function scheduledPosition(at: number) {
        const replay = renderScheduledAudio(session, at);
        assertEquals(replay.issues, []);
        let real = 0;
        for (let i = 0; i < replay.pcm.length; i += 4) {
          if (replay.pcm.subarray(i, i + 4).some((v) => v !== 0)) real++;
        }
        return Math.floor(real * 1000 / 44100);
      };
      await until(() => scheduledPosition(receiver.nowMs()) > displayed + 100);
      const originalSave = f.server.f.store.players.saveChanges;
      let saveEntered = false;
      f.server.f.store.players.saveChanges = async (changes) => {
        if (changes.players?.some((row) => row.state?.state === 'pause')) {
          saveEntered = true;
          await save.promise;
        }
        return originalSave(changes);
      };
      let deleted = false;
      const before = receiver.nowMs();
      const deletion = f.server.call('/players/1/speakers/1', 'DELETE').then(
        () => deleted = true,
      );
      await until(() => trace.cutoffs.length === 1);
      const after = receiver.nowMs();
      const expected = Math.floor(
        Number(trace.cutoffs[0].progress.sourceFrames) * 1000 / 44100,
      );
      const uncertainty =
        renderScheduledAudio(session, after).clockUncertaintyMs ?? 0;
      const low = scheduledPosition(before - uncertainty),
        high = scheduledPosition(after + uncertainty);
      assert(
        expected >= low && expected <= high,
        `cutoff ${expected} wire ${low}..${high}`,
      );
      assert(
        expected > displayed,
        'real cutoff differs from the stale progress observation',
      );
      const playback = f.players.get(1);
      const snapshot = playback.playerSnapshot;
      let reading = false, readDone = false;
      playback.playerSnapshot = () => {
        reading = true;
        return snapshot();
      };
      const read = f.server.call('/players/1').then((value) => {
        readDone = true;
        return value;
      });
      await until(() => reading);
      assertEquals(deleted, false, 'pause is not done before adoption');
      assertEquals(
        readDone,
        false,
        'GET cannot capture a provisional paused position',
      );
      assertEquals(saveEntered, false);
      assertEquals((await f.server.call('/players/2')).player.state, 'playing');
      capture.resolve();
      const { player } = await read;
      await deletion;
      await until(() => saveEntered);
      assertEquals(player.state, 'paused');
      assertEquals(player.positionMs, expected);
      assertEquals(
        (await f.server.f.store.playback.loadPlayerState(1))!.state,
        'play',
        'HTTP completed while storage still holds the old row',
      );
      save.resolve();
      await f.persistence.drain();
      assertEquals(
        (await f.server.f.store.playback.loadPlayerState(1))!.positionMs,
        player.positionMs,
      );
      assertEquals(
        (await f.server.call('/players/1')).player.positionMs,
        expected,
      );
      console.log('pause place controlled evidence', {
        displayed,
        cutoff: expected,
        receiver: { low, high },
        response: player.positionMs,
        saved: expected,
      });
      progress.resolve();
      await f.restart();
      assertEquals(
        (await f.server.call('/players/1')).player.positionMs,
        expected,
      );
    } finally {
      save.resolve();
      capture.resolve();
      progress.resolve();
      tails.release();
      await f.close();
    }
  },
});
