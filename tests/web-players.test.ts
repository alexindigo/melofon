import { assertEquals } from '@std/assert';
import {
  createPlayers,
  crossfadeFromField,
  isNoTarget,
  nextRepeat,
} from '../web/src/client/players.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type { Episode, PlayerDetails } from '../web/src/protocol/types.ts';
import { createEpisodePlayback } from '../web/src/client/episode-playback.ts';
import {
  playbackFixture,
  settled,
  testPlayer,
} from './helpers/web-playback.ts';

const detail = '/players/home';

Deno.test('short read lifetime rejects already-aborted household preparation before zero', async () => {
  const f = await setup();
  const controller = new AbortController();
  controller.abort();
  let zeros = 0;
  let readiness = 0;
  const restart = f.players.captureEpisodeTarget(() => {
    zeros++;
    return Promise.resolve();
  })!;
  await restart(
    { id: 'other' } as Episode,
    controller.signal,
    () => {
      readiness++;
      return Promise.resolve({
        episode: { id: 'other' } as Episode,
        fresh: true,
      });
    },
  );
  assertEquals(zeros, 0);
  assertEquals(readiness, 0);
  assertEquals(f.calls, []);
  assertEquals(f.players.state.busy, false);
  f.players.dispose();
});

for (const boundary of ['removal', 'download', 'zero'] as const) {
  for (const command of ['pause', 'next'] as const) {
    Deno.test(`reduction household Start over ${boundary} leaves current music free for ${command}`, async () => {
      const player = testPlayer({ state: 'playing' });
      const f = await setup(player, (id) => owner?.cancelPlayer(id));
      const held = Promise.withResolvers<void>();
      let waiting = false;
      let downloaded = false;
      const episode = {
        id: 'other',
        streamUrl: '/copy',
        status: 'completed',
      } as Episode;
      const restart = f.players.captureEpisodeTarget(() => {
        if (boundary !== 'zero') return Promise.resolve();
        waiting = true;
        return held.promise;
      })!;
      const owner = createEpisodePlayback({
        events: f.events,
        capture: () => ({
          id: 'home',
          play: () => Promise.resolve(),
          startOver: (value, _podcast, signal, ready) =>
            restart(value, signal, ready),
        }),
        remove: () => {
          waiting = true;
          return held.promise;
        },
        download: async () => {
          waiting = true;
          await held.promise;
          downloaded = true;
        },
        read: () =>
          Promise.resolve(
            downloaded
              ? episode
              : { ...episode, streamUrl: null, status: 'deleted' },
          ),
        reportError(error) {
          throw error;
        },
      });
      const removal = boundary === 'removal'
        ? owner.remove(episode.id, new AbortController().signal)
        : Promise.resolve();
      const starting = owner.startOver(
        boundary === 'download'
          ? { ...episode, streamUrl: null, status: 'new' }
          : episode,
        { id: 'show', title: 'Show' },
        new AbortController().signal,
      );
      for (let i = 0; i < 16; i++) await settled();
      assertEquals(waiting, true);
      assertEquals(f.players.state.busy, false);
      const replacement = f.players.command(command);
      f.take(`${detail}/${command}`, 'POST').reply({});
      await settled();
      await f.reply(player);
      await replacement;
      held.resolve();
      await Promise.all([removal, starting]);
      assertEquals(f.calls, []);
      owner.dispose();
      f.players.dispose();
    });
  }
}

for (
  const edit of ['shuffle', 'repeat', 'enqueue', 'captured enqueue'] as const
) {
  Deno.test(`reduction household busy write drops ${edit} without deferred request`, async () => {
    const f = await setup();
    const first = f.players.setRepeat('all');
    const held = f.take(detail, 'PATCH');
    const second = edit === 'shuffle'
      ? f.players.setShuffle(true)
      : edit === 'repeat'
      ? f.players.setRepeat('single')
      : edit === 'enqueue'
      ? f.players.enqueue([{ kind: 'song', id: 'a' }])
      : f.players.captureQueueTarget()!([{ kind: 'song', id: 'a' }], {
        where: 'next',
      });
    await settled();
    held.reply({});
    await settled();
    await f.reply(testPlayer());
    await first;
    await settled();
    assertEquals(f.calls, []);
    await second;
    f.players.dispose();
  });
}

for (const command of ['next', 'previous', 'seek'] as const) {
  Deno.test(`reduction household ordered ${command} waits for an occupied transport`, async () => {
    const player = testPlayer({
      capabilities: { isLive: false, isSeekable: true },
      durationMs: 90000,
    });
    const f = await setup(player);
    const first = f.players.command('play');
    const held = f.take(`${detail}/play`, 'POST');
    const second = command === 'seek'
      ? f.players.seek(5000)
      : f.players.command(command);
    await settled();
    assertEquals(f.calls, []);
    held.reply({});
    await settled();
    await f.reply(player);
    await first;
    await settled();
    const next = f.take(`${detail}/${command}`, 'POST');
    if (command === 'seek') {
      assertEquals(next.options.body, { positionMs: 5000 });
    }
    next.reply({});
    await settled();
    await f.reply(player);
    await second;
    assertEquals(f.calls, []);
    f.players.dispose();
  });
}

for (const current of [false, true]) {
  Deno.test(`reduction household ${current ? 'live' : 'new'} episode readiness yields to Pause without later transport`, async () => {
    const player = episodePlayer('old');
    const f = await setup(player);
    const ready = Promise.withResolvers<{ episode: Episode; fresh: boolean }>();
    let zeros = 0;
    const starting = f.players.captureEpisodeTarget(() => {
      zeros++;
      return Promise.resolve();
    })!(
      { id: current ? 'episode-1' : 'other' } as Episode,
      new AbortController().signal,
      () => ready.promise,
    );
    for (let i = 0; i < 12; i++) await settled();
    assertEquals(f.players.state.busy, false);
    assertEquals(zeros, current ? 0 : 1);
    const pause = f.players.command('pause');
    f.take(`${detail}/pause`, 'POST').reply({});
    await settled();
    await f.reply(player);
    await pause;
    ready.resolve({
      episode: { id: current ? 'episode-1' : 'other' } as Episode,
      fresh: true,
    });
    await starting;
    assertEquals(f.calls, []);
    f.players.dispose();
  });
}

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
    if (!state.current) {
      fixture.take(`${detail}/queue?view=all&limit=1`).reply({ total: 1 });
      await settled();
    }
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

for (
  const newer of ['pause', 'play', 'seek', 'reset', 'session', 'abort'] as const
) {
  for (const boundary of ['zero', 'read'] as const) {
    Deno.test(`household Start over held ${boundary} yields to newer ${newer}`, async () => {
      const f = await setup(episodePlayer('old'));
      const zero = Promise.withResolvers<void>();
      const signal = new AbortController();
      const read = Promise.withResolvers<{ episode: never; fresh: boolean }>();
      let reading = false;
      const restart = f.players.captureEpisodeTarget(() =>
        boundary === 'zero' ? zero.promise : Promise.resolve()
      )!;
      const starting = restart(
        { id: 'other' } as never,
        signal.signal,
        () => {
          reading = true;
          return boundary === 'read' ? read.promise : Promise.resolve({
            episode: { id: 'other' } as never,
            fresh: true,
          });
        },
      );
      if (boundary === 'read') {
        await settled();
        assertEquals(reading, true);
      }
      let replacement: Promise<void> | undefined;
      if (newer === 'pause' || newer === 'play') {
        replacement = f.players.command(newer);
      }
      if (newer === 'seek') replacement = f.players.seek(10);
      if (newer === 'reset') f.players.reset();
      if (newer === 'session') f.api.advanceGeneration();
      if (newer === 'abort') signal.abort();
      zero.resolve();
      read.resolve({ episode: { id: 'other' } as never, fresh: true });
      await starting;
      await settled();
      if (replacement) {
        if (newer !== 'seek') f.take(`${detail}/${newer}`, 'POST').reply({});
        // The fixture episode is not seekable; admission still supersedes zero.
        await settled();
        await f.reply(episodePlayer('old'));
        await replacement;
      }
      assertEquals(f.calls, []);
      f.players.dispose();
    });
  }
}

Deno.test('household Start over waits for occupied write then preserves the live occurrence', async () => {
  const player = episodePlayer('old');
  player.state = 'paused';
  const f = await setup(player);
  const older = f.players.command('pause');
  const held = f.take(`${detail}/pause`, 'POST');
  let zeros = 0;
  const restart = f.players.captureEpisodeTarget(() => {
    zeros++;
    return Promise.resolve();
  })!;
  const starting = restart(
    { id: 'episode-1' } as never,
    new AbortController().signal,
    () =>
      Promise.resolve({ episode: { id: 'episode-1' } as never, fresh: false }),
  );
  assertEquals(f.calls, []);
  held.reply({});
  await settled();
  await f.reply(player);
  await older;
  await settled();
  f.take(`${detail}/seek`, 'POST').reply({});
  await settled();
  f.take(`${detail}/play`, 'POST').reply({});
  await settled();
  await f.reply(player);
  await starting;
  assertEquals(zeros, 0);
  assertEquals(f.players.state.player?.current?.entryId, 'entry-1');
  assertEquals(f.calls, []);
  f.players.dispose();
});

Deno.test('household stopped Start over waits for zero receipt before fresh readiness and ordered enqueue', async () => {
  const player = { ...episodePlayer('old'), state: 'stopped' as const };
  const f = await setup(player);
  const zero = Promise.withResolvers<void>();
  let reads = 0;
  const restart = f.players.captureEpisodeTarget(() => zero.promise)!;
  const command = restart(
    { id: 'episode-1' } as never,
    new AbortController().signal,
    () => {
      reads++;
      return Promise.resolve({
        episode: { id: 'episode-1' } as never,
        fresh: true,
      });
    },
  );
  assertEquals(reads, 0);
  assertEquals(f.calls, []);
  zero.resolve();
  await settled();
  await settled();
  const enqueue = f.take(`${detail}/queue/items`, 'POST');
  assertEquals(reads, 1);
  assertEquals(enqueue.options.body, {
    references: [{ kind: 'episode', id: 'episode-1' }],
    where: 'next',
    startPlaying: true,
  });
  enqueue.reply({});
  await settled();
  await f.reply(player);
  await command;
  f.players.dispose();
});

Deno.test('household Start over does not start after failed zero or a changed live occurrence', async () => {
  const f = await setup(episodePlayer('old'));
  const failed = f.players.captureEpisodeTarget(() =>
    Promise.reject(new Error('zero failed'))
  )!;
  const failure = failed(
    { id: 'other' } as never,
    new AbortController().signal,
    () => {
      throw new Error('Must not prepare after failed zero');
    },
  ).catch((error) => error.message);
  assertEquals(await failure, 'zero failed');
  const restart = f.players.captureEpisodeTarget(() => Promise.resolve())!;
  const live = restart(
    { id: 'episode-1' } as never,
    new AbortController().signal,
    () =>
      Promise.resolve({ episode: { id: 'episode-1' } as never, fresh: false }),
  );
  await settled();
  const seek = f.take(`${detail}/seek`, 'POST');
  const refresh = f.players.refreshDetail();
  const next = episodePlayer('next');
  next.current!.entryId = 'next-occurrence';
  f.take(detail).reply({ player: next });
  await refresh;
  seek.reply({});
  await settled();
  await f.reply(next);
  await live;
  assertEquals(f.calls, []);
  f.players.dispose();
});

Deno.test('household occupied write admits only the newest transport and drops ordinary edits', async () => {
  const f = await setup(episodePlayer('old'));
  const first = f.players.command('play');
  const play = f.take(`${detail}/play`, 'POST');
  const obsolete = f.players.command('play');
  const pause = f.players.command('pause');
  const shuffle = f.players.setShuffle(true);
  const repeat = f.players.setRepeat('all');
  play.reply({});
  await settled();
  await f.reply(episodePlayer('old'));
  await first;
  await obsolete;
  f.take(`${detail}/pause`, 'POST').reply({});
  assertEquals(f.calls, []);
  await settled();
  await f.reply(episodePlayer('old'));
  await pause;
  await Promise.all([shuffle, repeat]);
  assertEquals(f.calls, []);
  f.players.dispose();
});

Deno.test('household captured episode Play remains cancellable while waiting for the write owner', async () => {
  const f = await setup(episodePlayer('old'));
  const first = f.players.command('pause');
  const pause = f.take(`${detail}/pause`, 'POST');
  const signal = new AbortController();
  const queued = f.players.captureQueueTarget()!(
    [{ kind: 'episode', id: 'other' }],
    { where: 'next', startPlaying: true },
    signal.signal,
  );
  signal.abort();
  pause.reply({});
  await settled();
  await f.reply(episodePlayer('old'));
  await Promise.all([first, queued]);
  assertEquals(f.calls, []);
  f.players.dispose();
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

function episodePlayer(version: string, id = 'home'): PlayerDetails {
  return testPlayer({
    id,
    current: {
      kind: 'episode',
      episode: {
        id: 'episode-1',
        podcastId: 'podcast-1',
        title: 'Episode',
        podcastTitle: 'Podcast',
        durationMs: 1000,
        artwork: {
          url: `/music/api/v1/artwork/podcast%3Apodcast-1?v=${version}`,
          version,
          width: null,
          height: null,
          thumbHash: null,
          dominantColor: null,
        },
      },
      playbackSource: 'server',
      label: 'Episode',
      playerId: id,
      playerName: id,
      commander: null,
      speakers: [],
      entryId: 'entry-1',
      positionMs: 10,
      positionAtMs: 0,
      startedAtMs: null,
      reportedAtMs: 0,
      playbackRate: 1,
    },
  });
}

function playerEpisodeCover(player: PlayerDetails | null) {
  return player?.current?.kind === 'episode'
    ? player.current.episode.artwork
    : null;
}

for (const ids of [['podcast-1'], '*'] satisfies (string[] | '*')[]) {
  Deno.test(`Web player podcast covers refresh selected and managed payloads for ${ids}`, async () => {
    const f = await setup(episodePlayer('old'));
    const managed = f.players.showManaged('bedroom');
    f.take('/players/bedroom').reply({
      player: episodePlayer('old', 'bedroom'),
    });
    await managed;
    const oldCover = playerEpisodeCover(f.players.state.player);
    assertEquals(oldCover?.version, 'old');
    f.change({});
    assertEquals(f.calls.length, 0);
    f.change({ podcasts: { ids, aspects: [] } });
    const selectedRead = f.take(detail);
    const managedRead = f.take('/players/bedroom');
    assertEquals(f.calls.length, 0, 'No household or queue read is needed');
    selectedRead.reply({ player: episodePlayer('fresh') });
    managedRead.reply({ player: episodePlayer('fresh', 'bedroom') });
    await settled();
    const expected = {
      ...oldCover,
      version: 'fresh',
      url:
        'http://melofon.home/music/api/v1/artwork/podcast%3Apodcast-1?v=fresh',
    };
    assertEquals(playerEpisodeCover(f.players.state.player), expected);
    assertEquals(playerEpisodeCover(f.players.state.managed), expected);
    assertEquals(f.players.state.selectedId, 'home');
    assertEquals(f.calls.length, 0);
    f.players.dispose();
  });
}

for (const episodeLane of ['selected', 'managed'] as const) {
  Deno.test(`Web player podcast covers invalidate the ${episodeLane} episode independently`, async () => {
    const f = await setup(
      episodeLane === 'selected' ? episodePlayer('old') : testPlayer(),
    );
    const managed = f.players.showManaged('bedroom');
    f.take('/players/bedroom').reply({
      player: episodeLane === 'managed'
        ? episodePlayer('old', 'bedroom')
        : testPlayer({ id: 'bedroom' }),
    });
    await managed;
    f.change({ podcasts: { ids: '*', aspects: [] } });
    const id = episodeLane === 'selected' ? 'home' : 'bedroom';
    f.take(`/players/${id}`).reply({ player: episodePlayer('fresh', id) });
    await settled();
    assertEquals(
      playerEpisodeCover(
        episodeLane === 'selected'
          ? f.players.state.player
          : f.players.state.managed,
      )?.version,
      'fresh',
    );
    assertEquals(f.calls.length, 0);
    f.players.dispose();
  });
}

Deno.test('Web player podcast covers do not read song, web, null or absent views', async () => {
  const f = await setup();
  const media = episodePlayer('unused').current!;
  const currents: PlayerDetails['current'][] = [
    null,
    {
      ...media,
      kind: 'song',
      song: {
        id: 'song-1',
        title: 'Song',
        label: 'Song',
        albumId: null,
        albumName: null,
        albumLabel: null,
        artistId: null,
        artistName: null,
        artistLabel: '',
        durationMs: 1000,
        isVideo: false,
        streamUrl: '/stream/song-1',
        hlsUrl: null,
      },
    },
    ...(['station', 'url'] as const).map((kind) => ({
      ...media,
      kind,
      media: {
        title: 'Web',
        artistName: null,
        durationMs: null,
        mode: 'live' as const,
        isSeekable: false,
        streamTitle: null,
      },
    })),
  ];
  for (const current of currents) {
    const refresh = f.players.refreshDetail();
    await f.reply(testPlayer({ current }));
    await refresh;
    const managed = f.players.showManaged('bedroom');
    f.take('/players/bedroom').reply({
      player: testPlayer({ id: 'bedroom', current }),
    });
    await managed;
    f.change({ podcasts: { ids: '*', aspects: [] } });
    assertEquals(f.calls.length, 0);
    f.players.closeManaged();
  }
  f.players.reset();
  f.change({ podcasts: { ids: '*', aspects: [] } });
  assertEquals(f.calls.length, 0);
  f.players.dispose();
});

for (const transition of ['selection', 'reset', 'session'] as const) {
  Deno.test(`Web player podcast covers discard selected and managed refreshes after ${transition}`, async () => {
    const f = await setup(episodePlayer('old'));
    const list = f.players.refresh();
    f.take('/players').reply({
      players: [
        episodePlayer('old'),
        episodePlayer('new-selection', 'kitchen'),
      ],
    });
    await settled();
    await f.reply(episodePlayer('old'));
    await list;
    const managed = f.players.showManaged('bedroom');
    f.take('/players/bedroom').reply({
      player: episodePlayer('old', 'bedroom'),
    });
    await managed;
    f.change({ podcasts: { ids: '*', aspects: [] } });
    const staleSelected = f.take(detail);
    const staleManaged = f.take('/players/bedroom');
    if (transition === 'selection') {
      f.players.select('kitchen');
      const switched = f.players.showManaged('office');
      f.take('/players/kitchen').reply({
        player: episodePlayer('new-selection', 'kitchen'),
      });
      f.take('/players/office').reply({
        player: episodePlayer('new-selection', 'office'),
      });
      await switched;
    } else {
      if (transition === 'session') f.api.advanceGeneration();
      f.players.reset();
    }
    assertEquals(staleSelected.options.signal?.aborted, true);
    assertEquals(staleManaged.options.signal?.aborted, true);
    staleSelected.reply({ player: episodePlayer('stale') });
    staleManaged.reply({ player: episodePlayer('stale', 'bedroom') });
    await settled();
    const expected = transition === 'selection' ? 'new-selection' : undefined;
    assertEquals(playerEpisodeCover(f.players.state.player)?.version, expected);
    assertEquals(
      playerEpisodeCover(f.players.state.managed)?.version,
      expected,
    );
    assertEquals(f.players.state.error, null);
    assertEquals(f.players.state.managedError, null);
    assertEquals(f.calls.length, 0);
    f.players.dispose();
  });
}

Deno.test('Web player podcast covers keep newer payloads when superseded reads finish last', async () => {
  const f = await setup(episodePlayer('old'));
  const managed = f.players.showManaged('bedroom');
  f.take('/players/bedroom').reply({ player: episodePlayer('old', 'bedroom') });
  await managed;
  f.change({ podcasts: { ids: ['podcast-1'], aspects: [] } });
  const oldSelected = f.take(detail);
  const oldManaged = f.take('/players/bedroom');
  f.change({ podcasts: { ids: '*', aspects: [] } });
  const newSelected = f.take(detail);
  const newManaged = f.take('/players/bedroom');
  assertEquals(oldSelected.options.signal?.aborted, true);
  assertEquals(oldManaged.options.signal?.aborted, true);
  newSelected.reply({ player: episodePlayer('latest') });
  newManaged.reply({ player: episodePlayer('latest', 'bedroom') });
  await settled();
  oldSelected.reply({ player: episodePlayer('stale') });
  oldManaged.reply({ player: episodePlayer('stale', 'bedroom') });
  await settled();
  assertEquals(playerEpisodeCover(f.players.state.player)?.version, 'latest');
  assertEquals(playerEpisodeCover(f.players.state.managed)?.version, 'latest');
  assertEquals(f.calls.length, 0);
  f.players.dispose();
});

Deno.test('Web player podcast covers cannot read or publish across a session generation', async () => {
  const f = await setup(episodePlayer('old'));
  const managed = f.players.showManaged('bedroom');
  f.take('/players/bedroom').reply({ player: episodePlayer('old', 'bedroom') });
  await managed;
  f.change({ podcasts: { ids: '*', aspects: [] } });
  const staleSelected = f.take(detail);
  const staleManaged = f.take('/players/bedroom');
  f.api.advanceGeneration();
  f.change({ podcasts: { ids: '*', aspects: [] } });
  assertEquals(f.calls.length, 0);
  staleSelected.reject(new Error('Previous session failed'));
  staleManaged.reply({ player: episodePlayer('stale', 'bedroom') });
  await settled();
  assertEquals(playerEpisodeCover(f.players.state.player)?.version, 'old');
  assertEquals(playerEpisodeCover(f.players.state.managed)?.version, 'old');
  assertEquals(f.players.state.error, null);
  assertEquals(f.players.state.managedError, null);
  f.players.dispose();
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
