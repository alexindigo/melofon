import { assertEquals } from '@std/assert';
import {
  createPlayers,
  crossfadeFromField,
  isNoTarget,
  nextRepeat,
} from '../web/src/client/players.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type { PlayerDetails } from '../web/src/protocol/types.ts';
import {
  playbackFixture,
  settled,
  testPlayer,
} from './helpers/web-playback.ts';

const detail = '/players/home';

Deno.test('Web player repeat advances through off, all and single', () => {
  assertEquals(nextRepeat('off'), 'all');
  assertEquals(nextRepeat('all'), 'single');
  assertEquals(nextRepeat('single'), 'off');
});

Deno.test('Web player crossfade converts decimal seconds without clamping or losing precision', () => {
  for (
    const [input, ms] of [['0', 0], ['.001', 1], ['1.005', 1005], [
      '13.000',
      13000,
    ]] as const
  ) {
    assertEquals(crossfadeFromField(input), ms);
  }
  for (
    const input of ['', ' ', '-0.001', '13.001', '0.0009', '1e0', 'Infinity']
  ) {
    assertEquals(crossfadeFromField(input), undefined);
  }
});

async function setup(
  player = testPlayer(),
  onPlaybackIntent?: (id: string) => void,
) {
  const fixture = playbackFixture();
  const players = createPlayers({
    ...fixture,
    remembered: () => null,
    remember() {},
    onPlaybackIntent,
  });
  async function reply(state: PlayerDetails) {
    fixture.take(detail).reply({ player: state });
    await settled();
    fixture.take(`${detail}/queue?view=all&limit=1`).reply({ total: 1 });
    await settled();
  }
  const start = players.start();
  fixture.take('/players').reply({ players: [player] });
  await settled();
  await reply(player);
  await start;
  return { ...fixture, reply, players };
}

Deno.test('household Play and Pause cancel waiting episode intents on that player only', async () => {
  const intents: string[] = [];
  const f = await setup(testPlayer(), (id) => intents.push(id));
  for (const command of ['play', 'pause'] as const) {
    const sending = f.players.command(command);
    assertEquals(intents.at(-1), 'home');
    f.take(`${detail}/${command}`, 'POST').reply({});
    await settled();
    await f.reply(testPlayer());
    await sending;
  }
  const enqueue = f.players.captureQueueTarget()!;
  const sending = enqueue([{ kind: 'song', id: 'a' }], {
    where: 'next',
    startPlaying: true,
  });
  assertEquals(intents, ['home', 'home', 'home']);
  f.take(`${detail}/queue/items`, 'POST').reply({});
  await settled();
  await f.reply(testPlayer());
  await sending;
});

Deno.test('Web editing a player fences stale details without changing the playback target', async () => {
  const { players, take, change, calls } = await setup();
  const first = players.showManaged('bedroom');
  const stale = take('/players/bedroom');
  const second = players.showManaged('kitchen');
  take('/players/kitchen').reply({
    player: testPlayer({ id: 'kitchen', name: 'Kitchen' }),
  });
  await second;
  assertEquals(stale.options.signal?.aborted, true);
  stale.reply({ player: testPlayer({ id: 'bedroom', name: 'Bedroom' }) });
  await first;
  assertEquals(players.state.managed?.name, 'Kitchen');
  assertEquals(players.state.selectedId, 'home');
  change({ players: { ids: ['kitchen'], aspects: ['options'] } });
  const refresh = take('/players/kitchen');
  players.closeManaged();
  assertEquals(refresh.options.signal?.aborted, true);
  refresh.reply({ player: testPlayer({ id: 'kitchen', crossfadeMs: 1000 }) });
  await settled();
  assertEquals(players.state.managed, null);
  assertEquals(calls.length, 0);
});

Deno.test('Web player modes and seek use exact payloads and independent capabilities', async () => {
  const player = testPlayer({
    capabilities: { isLive: true, isSeekable: true },
    durationMs: 0,
  });
  const { players, take, reply, calls } = await setup(player);
  for (
    const [pending, path, method, expected] of [
      [() => players.setShuffle(true), detail, 'PATCH', {
        isShuffleEnabled: true,
      }],
      [() => players.setRepeat('single'), detail, 'PATCH', {
        repeat: 'single',
      }],
      [() => players.seek(42.4), `${detail}/seek`, 'POST', { positionMs: 42 }],
    ] as const
  ) {
    const completion = pending();
    const write = take(path, method);
    assertEquals(write.options.body, expected);
    write.reply({ player });
    await settled();
    await reply(player);
    await completion;
  }
  const refresh = players.refreshDetail();
  await reply(testPlayer());
  await refresh;
  const notSeekable = players.seek(42);
  await settled();
  await reply(testPlayer());
  await notSeekable;
  assertEquals(calls.length, 0);
  assertEquals(isNoTarget(new ApiError(409, { code: 'no_target' })), true);
  assertEquals(isNoTarget(new ApiError(400, { code: 'no_target' })), false);
});

Deno.test('Web player keeps pointer-down volume across WS; one PUT in flight, latest intent wins', async () => {
  const { players, take, reply, change, calls } = await setup();
  players.beginVolume();
  change({ players: { ids: ['home'], aspects: ['volume'] } });
  await reply(testPlayer({ volume: 25 }));
  assertEquals(players.state.volumeIntent, 50);
  players.previewVolume(60);
  const first = take(`${detail}/volume`, 'PUT');
  assertEquals(first.options.body, { volume: 60 });
  players.previewVolume(70);
  players.previewVolume(80.3);
  players.setVolume(80.3);
  players.endVolume();
  assertEquals(calls.length, 0);
  assertEquals(players.state.volumeIntent, 80);
  first.reply({ player: testPlayer({ volume: 60 }) });
  await settled();
  assertEquals(players.state.volumeIntent, 80);
  const last = take(`${detail}/volume`, 'PUT');
  assertEquals(last.options.body, { volume: 80 });
  last.reply({ player: testPlayer({ volume: 80 }) });
  await settled();
  await reply(testPlayer({ volume: 80 }));
  assertEquals(players.state.volumeIntent, null);
  assertEquals(players.state.player?.volume, 80);
});

Deno.test('Web player sends one explicit master zero per interaction even when its saved volume is zero', async () => {
  const zero = testPlayer({ volume: 0 });
  const { players, take, reply, calls } = await setup(zero);
  for (let interaction = 0; interaction < 2; interaction++) {
    players.beginVolume();
    players.previewVolume(0);
    players.previewVolume(0);
    assertEquals(calls.length, 0);
    players.setVolume(0);
    const pending = take(`${detail}/volume`, 'PUT');
    assertEquals(pending.options.body, { volume: 0 });
    assertEquals(calls.length, 0);
    players.endVolume();
    pending.reply({ player: zero });
    await settled();
    await reply(zero);
    assertEquals(calls.length, 0);
  }
});

Deno.test('Web player drag starting at master zero sends only the new level', async () => {
  const { players, take, reply, calls } = await setup(
    testPlayer({ volume: 0 }),
  );
  players.beginVolume();
  players.previewVolume(0);
  assertEquals(calls.length, 0, 'A pointer-down at zero is not a mute');
  players.previewVolume(10);
  players.setVolume(10);
  players.endVolume();
  const write = take(`${detail}/volume`, 'PUT');
  assertEquals(write.options.body, { volume: 10 });
  const player = testPlayer({ volume: 10 });
  write.reply({ player });
  await settled();
  await reply(player);
  assertEquals(calls.length, 0);
});

Deno.test('Web player queues a second explicit master zero during a failed first PUT', async () => {
  const zero = testPlayer({ volume: 0 });
  const { players, take, reply, calls } = await setup(zero);
  players.beginVolume();
  players.previewVolume(0);
  players.setVolume(0);
  players.endVolume();
  const first = take(`${detail}/volume`, 'PUT');

  players.beginVolume();
  players.previewVolume(0);
  players.previewVolume(0);
  players.setVolume(0);
  players.endVolume();
  assertEquals(calls.length, 0);
  first.reject(new Error('First PUT failed'));
  await settled();
  const second = take(`${detail}/volume`, 'PUT');
  assertEquals(second.options.body, { volume: 0 });
  second.reply({ player: zero });
  await settled();
  await reply(zero);
  assertEquals(calls.length, 0);
});

Deno.test('Web player does not commit cancelled zero previews and deduplicates a drag ending at zero', async () => {
  const zero = testPlayer({ volume: 0 });
  const { players, take, reply, calls } = await setup(zero);
  players.beginVolume();
  players.previewVolume(0);
  players.endVolume();
  assertEquals(calls.length, 0);
  assertEquals(players.state.volumeIntent, null);

  players.beginVolume();
  players.previewVolume(20);
  const first = take(`${detail}/volume`, 'PUT');
  players.previewVolume(0);
  players.setVolume(0);
  players.endVolume();
  first.reply({ player: testPlayer({ volume: 20 }) });
  await settled();
  const last = take(`${detail}/volume`, 'PUT');
  assertEquals(last.options.body, { volume: 0 });
  last.reply({ player: zero });
  await settled();
  await reply(zero);
  assertEquals(calls.length, 0);
});

Deno.test('Web player management refetches household and selected state after each write', async () => {
  const { players, take, reply } = await setup();
  const player = testPlayer();
  for (
    const [run, path, method, body] of [
      [() => players.create('Bedroom'), '/players', 'POST', {
        name: 'Bedroom',
      }],
      [
        () =>
          players.patch('home', {
            name: 'Household',
            isConsumeEnabled: true,
            crossfadeMs: 13000,
          }),
        detail,
        'PATCH',
        { name: 'Household', isConsumeEnabled: true, crossfadeMs: 13000 },
      ],
      [
        () => players.setDefault('home'),
        `${detail}/default`,
        'POST',
        undefined,
      ],
      [() => players.remove('bed'), '/players/bed', 'DELETE', undefined],
    ] as const
  ) {
    const completion = run();
    const request = take(path, method);
    assertEquals(request.options.body, body);
    request.reply(undefined);
    await settled();
    take('/players').reply({ players: [player] });
    await settled();
    await reply(player);
    await completion;
  }
});
