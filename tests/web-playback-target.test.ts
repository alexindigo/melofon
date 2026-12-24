import { assert, assertEquals, assertThrows } from '@std/assert';
import { createArtworkCache } from '../web/src/client/artwork-cache.ts';
import { createPlayersTarget } from '../web/src/client/players-target.ts';
import {
  createPlayers,
  transportAvailability,
} from '../web/src/client/players.ts';
import { createQueue } from '../web/src/client/queue.ts';
import {
  playbackFixture,
  settled,
  testPlayer,
} from './helpers/web-playback.ts';

Deno.test('local unseekable live transport disables navigation and queue modes but keeps play and pause', () => {
  const live = testPlayer({
    state: 'playing',
    capabilities: { isLive: true, isSeekable: false },
  });
  const state = {
    player: live,
    busy: false,
    hasQueueItems: true,
  };
  assertEquals(transportAvailability({ kind: 'local', state }), {
    active: true,
    canPlayPause: true,
    canNavigate: false,
    canChangeQueueModes: false,
  });
  assertEquals(
    transportAvailability({
      kind: 'local',
      state: { ...state, busy: true, hasQueueItems: false },
    }).canPlayPause,
    true,
  );
  assertEquals(
    transportAvailability({
      kind: 'local',
      state: {
        ...state,
        player: { ...live, state: 'stopped' },
        hasQueueItems: false,
      },
    }).canPlayPause,
    true,
  );
  assertEquals(transportAvailability({ kind: 'household', state }), {
    active: true,
    canPlayPause: true,
    canNavigate: true,
    canChangeQueueModes: true,
  });
  assertEquals(
    transportAvailability({
      kind: 'local',
      state: {
        ...state,
        player: { ...live, capabilities: { isLive: false, isSeekable: true } },
      },
    }),
    {
      active: true,
      canPlayPause: true,
      canNavigate: true,
      canChangeQueueModes: true,
    },
  );
});

Deno.test('household target exposes the live player, server clock and queue', async () => {
  const fixture = playbackFixture();
  const players = createPlayers({
    ...fixture,
    remembered: () => null,
    remember() {},
  });
  const queue = createQueue({
    server: () => null,
    ...fixture,
    covers: createArtworkCache(fixture),
    readSong() {
      throw new Error('Unexpected song lookup');
    },
  });
  let clockOffset = 100;
  const target = createPlayersTarget(players, queue, () => clockOffset);
  assertEquals(target.position(1000), 0);
  assertEquals(target.captureQueueTarget(), null);
  assert(target.queue === queue);
  assertEquals(target.previewVolume, players.previewVolume);
  assertEquals(target.setVolume, players.setVolume);
  assertEquals(target.commitUnchangedVolume?.(0), true);
  assertEquals(target.commitUnchangedVolume?.(50), false);

  const player = testPlayer({
    state: 'playing',
    positionAtMs: 900,
    positionMs: 100,
    durationMs: 1200,
    current: {
      kind: 'url',
      media: {
        title: 'Test track',
        artistName: null,
        durationMs: 1200,
        mode: 'finite',
        isSeekable: true,
        streamTitle: null,
      },
      playbackSource: 'server',
      label: 'Home',
      playerId: 'home',
      playerName: 'Home',
      commander: null,
      speakers: [],
      entryId: 'one',
      playbackRate: 1,
      positionMs: 100,
      positionAtMs: 900,
      startedAtMs: null,
      reportedAtMs: 900,
    },
  });
  const start = players.start();
  fixture.take('/players').reply({ players: [player] });
  await settled();
  fixture.take('/players/home').reply({ player });
  await start;

  assertEquals(target.state.selectedId, 'home');
  assertEquals(target.state.hasQueueItems, true);
  assertEquals(fixture.calls.length, 0);
  assertEquals(target.state.player?.current?.entryId, 'one');
  assertEquals(target.position(1000), 300);
  clockOffset = 150;
  assertEquals(target.position(1000), 350);
  const enqueue = target.captureQueueTarget();
  assert(enqueue);
  players.reset();
  assertThrows(() => enqueue([{ kind: 'song', id: 'a' }], {}), Error);
  queue.dispose();
  players.dispose();
});
