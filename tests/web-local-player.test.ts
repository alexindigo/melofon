import {
  assertEquals,
  assertExists,
  assertObjectMatch,
  assertRejects,
} from '@std/assert';
import { createCapabilities } from '../web/src/client/capabilities.ts';
import {
  createLocalPlayer,
  episodePlaybackFailure,
  replayGain,
} from '../web/src/client/local-player.ts';
import {
  createPlaybackLeadership,
  createPlaybackReporter,
} from '../web/src/client/playback-reporter.ts';
import { createSavedQueue } from '../web/src/client/saved-queue.ts';
import type { AudioPort } from '../web/src/protocol/local-playback.ts';
import { createEpisodeProgress } from '../web/src/client/episode-progress.ts';
import { createEpisodeActions } from '../web/src/client/episode-actions.ts';
import { createEpisodePlayback } from '../web/src/client/episode-playback.ts';
import { createPodcasts } from '../web/src/client/podcasts.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type {
  Episode,
  Me,
  Podcast,
  RadioStation,
  Server,
  Song,
} from '../web/src/protocol/types.ts';
import { playbackChannels, playbackClock } from './helpers/local-playback.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

Deno.test('browser registers playable profiles once per session only when absent', async () => {
  const fixture = playbackFixture();
  const caps = createCapabilities(
    fixture.api,
    'Browser',
    (mime) => mime === 'audio/mpeg',
  );
  const start = caps.start();
  assertEquals(caps.start() === start, true);
  fixture.take('/me/playback-capabilities').reply({ capabilities: null });
  await Promise.resolve();
  const put = fixture.take('/me/playback-capabilities', 'PUT');
  assertEquals(put.options.body, {
    name: 'Browser',
    platform: 'Web',
    directPlayProfiles: [{
      containers: ['mp3'],
      audioCodecs: ['mp3'],
      protocols: ['http'],
    }],
    transcodingProfiles: [{
      container: 'mp3',
      audioCodec: 'mp3',
      protocol: 'http',
    }],
  });
  put.reply({ capabilities: put.options.body });
  await start;
  fixture.api.advanceGeneration();
  const again = caps.start();
  fixture.take('/me/playback-capabilities').reply({
    capabilities: put.options.body,
  });
  await again;
  assertEquals(fixture.calls.length, 0);
});

const song = {
  id: 'a',
  label: 'A',
  durationMs: 90_000,
  metadata: { trackGain: 6, trackPeak: 0.8, albumGain: -6, albumPeak: 1 },
  artwork: null,
} as Song;

async function localQueueFixture(
  resolveReferences: Parameters<
    typeof createLocalPlayer
  >[0]['resolveReferences'] = () => Promise.resolve(['a']),
  radioStream: Parameters<typeof createLocalPlayer>[0]['radioStream'] = () =>
    Promise.resolve({
      url: 'http://melofon.home/radio',
      contentType: 'audio/mpeg',
    }),
  reportError: (
    error: unknown,
    retry?: () => Promise<void>,
  ) => void = (error) => {
    throw error;
  },
  readSong: Parameters<typeof createLocalPlayer>[0]['readSong'] = (id) =>
    Promise.resolve({ ...song, id }),
  progressOptions?: {
    read?: (id: string, signal: AbortSignal) => Promise<Episode>;
    publish?: Parameters<typeof createEpisodeProgress>[0]['publish'];
  },
) {
  const fixture = playbackFixture();
  const clock = playbackClock();
  const channel = playbackChannels();
  let version = 1;
  let updatedAtMs = 1000;
  let queue = { songIds: ['a', 'b', 'c'], currentIndex: 0, positionMs: 0 };
  type Request = ReturnType<typeof fixture.take>;
  let interceptWrite:
    | ((request: Request, apply: () => void) => void)
    | undefined;
  let interceptHead: ((request: Request) => void) | undefined;
  let playing = false;
  let clears = 0;
  let audioUrl: string | undefined;
  let onAudioEvent!: Parameters<AudioPort['listen']>[0];
  let sample = 0;
  const reports: unknown[] = [];
  const writes: unknown[] = [];
  const seeks: number[] = [];
  const loads: { url: string; position: number }[] = [];
  let pendingPlay: Promise<void> | undefined;
  const progressWrites: { body: unknown; keepalive: boolean }[] = [];
  const progressReads: string[] = [];
  let progressReply = podcastEpisode;
  let holdProgress: ((request: Request) => void) | undefined;
  let intentListener: ((id: string) => void) | undefined;
  const api = {
    ...fixture.api,
    get generation() {
      return fixture.api.generation;
    },
    request<T>(
      path: string,
      options?: Parameters<typeof fixture.api.request>[1],
    ) {
      const pending = fixture.api.request<T>(path, options);
      const request = fixture.take(path, options?.method ?? 'GET');
      if (path.endsWith('/progress') && options?.method === 'PUT') {
        progressWrites.push({
          body: options.body,
          keepalive: !!options.keepalive,
        });
        if (holdProgress) holdProgress(request);
        else request.reply({ progress: { changedAtMs: clock.now() } });
      } else if (path === '/me/queue' && options?.method === 'PUT') {
        writes.push(options.body);
        const apply = () => {
          if (
            (options.body as { expectedVersion: number }).expectedVersion !==
              version
          ) {
            request.reject(new ApiError(409, { code: 'queue_conflict' }));
            return;
          }
          queue = options.body as typeof queue;
          request.reply({
            version: ++version,
            queue: { ...queue, updatedAtMs: ++updatedAtMs },
          });
        };
        const intercept = interceptWrite;
        interceptWrite = undefined;
        if (intercept) intercept(request, apply);
        else apply();
      } else if (path === '/me/queue') {
        request.reply({ version, queue: { ...queue, updatedAtMs } });
      } else if (options?.method === 'HEAD') {
        if (interceptHead) interceptHead(request);
        else request.reply(undefined, { 'Accept-Ranges': 'bytes' });
      } else {
        if (path === '/me/playback') reports.push(options?.body);
        request.reply({ accepted: true });
      }
      return pending;
    },
  };
  const progress = createEpisodeProgress({
    api,
    clock,
    events: fixture.events,
    enabled: () => !!progressOptions,
    active: () => true,
    clockOffsetMs: () => 0,
    publish: progressOptions?.publish,
    revalidate: (id, signal) =>
      progressOptions?.read
        ? progressOptions.read(id, signal)
        : Promise.resolve({ ...progressReply, id }),
    read(id, signal) {
      progressReads.push(id);
      return progressOptions?.read
        ? progressOptions.read(id, signal)
        : Promise.resolve({ ...progressReply, id });
    },
  });
  const saved = createSavedQueue({ ...fixture, api });
  const local = createLocalPlayer({
    api,
    clock,
    saved,
    progress,
    reporter: createPlaybackReporter(api, clock),
    radioStream,
    supportsAudio: (mime) => mime === 'audio/mpeg',
    channel,
    tabId: 'a',
    capabilitiesReady: () => Promise.resolve(),
    readSong,
    resolveReferences,
    gainMode: () => 'off',
    random: () => 0,
    reportError,
    onPlaybackIntent: (id) => intentListener?.(id),
    audio: {
      position: () => sample,
      load(url, position) {
        loads.push({ url, position });
        audioUrl = url;
        sample = position;
      },
      seek(value) {
        seeks.push(value);
        sample = value;
      },
      play() {
        playing = true;
        const pending = pendingPlay;
        pendingPlay = undefined;
        return pending ?? Promise.resolve();
      },
      pause() {
        playing = false;
      },
      clear() {
        clears++;
        playing = false;
        audioUrl = undefined;
      },
      volume() {},
      gain() {},
      prepareGain() {},
      listen(listener) {
        onAudioEvent = listener;
        return () => {};
      },
    },
  });
  local.start('user');
  await saved.start();
  return {
    local,
    api,
    progress,
    events: fixture.events,
    change: fixture.change,
    onIntent(listener: (id: string) => void) {
      intentListener = listener;
    },
    target: local.target,
    clock,
    channel,
    reports,
    writes,
    seeks,
    loads,
    get nativePosition() {
      return sample;
    },
    holdPlay() {
      const pending = Promise.withResolvers<void>();
      pendingPlay = pending.promise;
      return pending;
    },
    progressWrites,
    progressReads,
    progressReply(episode: Episode) {
      progressReply = episode;
    },
    holdProgress(request: (request: Request) => void) {
      holdProgress = request;
    },
    get clears() {
      return clears;
    },
    get savedEntries() {
      return saved.state.entries;
    },
    get serverQueue() {
      return queue;
    },
    publishQueue(
      songIds: string[],
      currentIndex = 0,
      positionMs = 0,
      savedByAnotherDevice = false,
    ) {
      queue = { songIds, currentIndex, positionMs };
      if (savedByAnotherDevice) updatedAtMs++;
      version++;
      fixture.change({ 'saved-queue': { ids: '*', aspects: [] } });
    },
    audioEvent: onAudioEvent,
    savedIdle: saved.idle,
    refreshSaved: saved.refresh,
    get audioUrl() {
      return audioUrl;
    },
    get savedPosition() {
      return saved.state.positionMs;
    },
    samplePosition(value: number) {
      sample = value;
    },
    nativePause() {
      playing = false;
    },
    /** A call or another app takes the audio, and may give it back. */
    outsidePause() {
      playing = false;
      onAudioEvent('paused');
    },
    outsidePlay() {
      playing = true;
      onAudioEvent('playing');
    },
    writeOnce(intercept: NonNullable<typeof interceptWrite>) {
      interceptWrite = intercept;
    },
    holdWrite() {
      const writing = Promise.withResolvers<
        { request: Request; apply: () => void }
      >();
      interceptWrite = (request, apply) => writing.resolve({ request, apply });
      return writing.promise;
    },
    holdHead() {
      const head = Promise.withResolvers<Request>();
      interceptHead = (request) => {
        interceptHead = undefined;
        head.resolve(request);
      };
      return head.promise;
    },
    get currentIndex() {
      return saved.state.currentIndex;
    },
    get playing() {
      return playing;
    },
    dispose() {
      local.reset();
      saved.dispose();
    },
  };
}

function restartActions(f: Awaited<ReturnType<typeof localQueueFixture>>) {
  return createEpisodeActions({
    available: () => true,
    write: f.progress.mutate,
    startOver: f.local.startOverEpisode,
    reportError(error) {
      throw error;
    },
  });
}

for (const boundary of ['removal', 'download', 'zero', 'progress'] as const) {
  for (const command of ['pause', 'next'] as const) {
    Deno.test(`reduction local Start over ${boundary} leaves current music free for ${command}`, async () => {
      const held = Promise.withResolvers<void>();
      const deleted = Promise.withResolvers<void>();
      let waiting = false;
      let downloading = false;
      let downloaded = false;
      const f = await localQueueFixture(
        undefined,
        undefined,
        undefined,
        undefined,
        {
          read: async (id) => {
            if (boundary === 'progress') {
              waiting = true;
              await held.promise;
            }
            return { ...podcastEpisode, id };
          },
        },
      );
      const owner = createEpisodePlayback({
        events: f.events,
        capture: () => ({
          id: 'this-browser',
          play: f.local.playEpisode,
          startOver: f.local.startOverEpisode,
        }),
        remove: () => {
          waiting = true;
          return boundary === 'download' ? deleted.promise : held.promise;
        },
        download: async () => {
          waiting = true;
          downloading = true;
          await held.promise;
          downloaded = true;
        },
        read: () =>
          Promise.resolve(
            downloaded ? podcastEpisode : {
              ...podcastEpisode,
              status: 'deleted',
              streamUrl: null,
            },
          ),
        reportError(error) {
          throw error;
        },
      });
      f.onIntent(owner.cancelPlayer);
      const music = f.target.command('play');
      f.clock.tick(150);
      await music;
      const original = f.audioUrl;
      const removal = boundary === 'removal' || boundary === 'download'
        ? owner.remove(podcastEpisode.id, new AbortController().signal)
        : Promise.resolve();
      if (boundary === 'zero') {
        f.holdProgress((request) => {
          waiting = true;
          void held.promise.then(() =>
            request.reply({
              progress: { positionMs: 0, isPlayed: false, changedAtMs: 100 },
            })
          );
        });
      }
      const starting = owner.startOver(
        podcastEpisode,
        show,
        new AbortController().signal,
      );
      for (let i = 0; i < 16; i++) await settled();
      assertEquals(waiting, true);
      assertEquals(f.target.state.busy, false);
      assertEquals(f.playing, true);
      if (boundary === 'download') {
        assertEquals(downloading, false, 'replacement waits for removal');
        assertEquals(f.audioUrl, original);
        deleted.resolve();
        await removal;
        for (let i = 0; i < 16; i++) await settled();
        assertEquals(downloading, true);
        assertEquals(downloaded, false);
        assertEquals(f.target.state.busy, false);
        assertEquals(f.playing, true);
        assertEquals(f.audioUrl, original);
      }
      await f.target.command(command);
      assertEquals(
        f.target.state.player?.state,
        command === 'pause' ? 'paused' : 'playing',
      );
      assertEquals(f.currentIndex, command === 'pause' ? 0 : 1);
      held.resolve();
      await finishEpisodeCommand(
        f,
        Promise.all([removal, starting]).then(() => {}),
      );
      assertEquals(f.target.state.player?.current?.kind, 'song');
      assertEquals(f.seeks, []);
      assertEquals(f.audioUrl === original, command === 'pause');
      owner.dispose();
      f.dispose();
    });
  }
}

async function finishEpisodeCommand(
  f: Awaited<ReturnType<typeof localQueueFixture>>,
  command: Promise<void>,
) {
  // Flush promise continuations, then settle the existing audio election.
  for (let i = 0; i < 12; i++) await settled();
  f.clock.tick(150);
  await command;
}

for (const command of ['next', 'previous', 'seek'] as const) {
  Deno.test(`reduction local ordered ${command} waits for an occupied transport`, async () => {
    const f = await localQueueFixture();
    f.publishQueue(['a', 'b', 'c'], 1);
    for (let i = 0; i < 8; i++) await settled();
    const head = f.holdHead();
    const first = f.target.command('play');
    f.clock.tick(150);
    const held = await head;
    assertEquals(f.target.state.busy, true);
    const second = command === 'seek'
      ? f.target.seek(5000)
      : f.target.command(command);
    await settled();
    assertEquals(f.currentIndex, 1);
    assertEquals(f.target.position(f.clock.now()), 0);
    held.reply(undefined, { 'Accept-Ranges': 'bytes' });
    await finishEpisodeCommand(f, Promise.all([first, second]).then(() => {}));
    assertEquals(
      f.currentIndex,
      command === 'next' ? 2 : command === 'previous' ? 0 : 1,
    );
    if (command === 'seek') {
      assertEquals(f.target.position(f.clock.now()), 5000);
    }
    f.dispose();
  });
}

for (const current of [false, true]) {
  Deno.test(`reduction local ${current ? 'live' : 'new'} episode readiness yields to Pause without later audio`, async () => {
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    await startLocalEpisode(
      f,
      current ? podcastEpisode : { ...podcastEpisode, id: 'outgoing' },
    );
    f.samplePosition(12000);
    const original = f.audioUrl;
    const ready = Promise.withResolvers<{ episode: Episode; fresh: boolean }>();
    const starting = f.local.startOverEpisode(
      podcastEpisode,
      show,
      undefined,
      () => ready.promise,
    );
    for (let i = 0; i < 12; i++) await settled();
    assertEquals(f.target.state.busy, false);
    await f.target.command('pause');
    ready.resolve({ episode: podcastEpisode, fresh: true });
    await starting;
    assertEquals(f.playing, false);
    assertEquals(f.target.state.player?.state, 'paused');
    assertEquals(f.audioUrl, original);
    assertEquals(f.seeks, []);
    assertEquals(f.target.position(f.clock.now()), 12000);
    f.dispose();
  });
}

for (const event of ['ended', 'error'] as const) {
  Deno.test(`short read lifetime preserves existing ${event} during held readiness`, async () => {
    const errors: unknown[] = [];
    const f = await localQueueFixture(
      undefined,
      undefined,
      (error) => errors.push(error),
      undefined,
      {},
    );
    await startLocalEpisode(f, { ...podcastEpisode, id: 'outgoing' });
    f.samplePosition(12000);
    const ready = Promise.withResolvers<{ episode: Episode; fresh: boolean }>();
    let waiting = false;
    const starting = f.local.startOverEpisode(
      podcastEpisode,
      show,
      undefined,
      () => {
        waiting = true;
        return ready.promise;
      },
    );
    for (let i = 0; i < 12; i++) await settled();
    assertEquals(waiting, true);
    assertEquals(f.target.state.busy, false);
    f.audioEvent(event);
    await settled();
    assertEquals(f.target.state.player?.state, 'stopped');
    assertEquals(f.playing, false);
    assertEquals(errors.length, event === 'error' ? 1 : 0);
    const expected = [
      { positionMs: 0 },
      event === 'ended' ? { isPlayed: true } : { positionMs: 12000 },
    ];
    assertEquals(f.progressWrites.map((write) => write.body), expected);
    ready.resolve({ episode: podcastEpisode, fresh: true });
    await finishEpisodeCommand(f, starting);
    assertEquals(f.audioUrl, undefined);
    assertEquals(f.target.state.player?.state, 'stopped');
    assertEquals(f.seeks, []);
    assertEquals(f.progressWrites.map((write) => write.body), expected);
    f.dispose();
  });
}

Deno.test('Start over replaces preparation instead of dropping the current episode restart', async () => {
  const held = Promise.withResolvers<Episode>();
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {
      read: (id) =>
        id === 'busy-B' ? held.promise : Promise.resolve(podcastEpisode),
    },
  );
  const actions = restartActions(f);
  await startLocalEpisode(f);
  f.samplePosition(12000);
  const older = f.local.playEpisode({ ...podcastEpisode, id: 'busy-B' }, show);
  await settled();
  assertEquals(f.target.state.busy, false);
  const restart = actions.startOver(podcastEpisode, show);
  await settled();
  held.resolve({ ...podcastEpisode, id: 'busy-B' });
  await settled();
  f.clock.tick(150);
  await Promise.all([older, restart]);
  assertEquals(f.target.state.player?.current?.kind, 'episode');
  assertEquals(
    f.target.state.player?.current?.entryId,
    `episode-${podcastEpisode.id}`,
  );
  assertEquals(f.target.position(f.clock.now()), 0);
  f.local.reset();
});

for (const newer of ['pause', 'play'] as const) {
  Deno.test(`Start over held zero cannot override newer ${newer}`, async () => {
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    const actions = restartActions(f);
    await startLocalEpisode(f, { ...podcastEpisode, id: 'current-C' });
    const held = Promise.withResolvers<void>();
    f.holdProgress((request) => {
      void held.promise.then(() =>
        request.reply({
          progress: { positionMs: 0, isPlayed: false, changedAtMs: 100 },
        })
      );
    });
    const restart = actions.startOver(podcastEpisode, show);
    await settled();
    const replacement = newer === 'pause'
      ? f.target.command('pause')
      : f.local.playEpisode({ ...podcastEpisode, id: 'newer-D' }, show);
    held.resolve();
    await finishEpisodeCommand(
      f,
      Promise.all([restart, replacement]).then(() => {}),
    );
    assertEquals(
      f.target.state.player?.current?.entryId,
      newer === 'pause' ? 'episode-current-C' : 'episode-newer-D',
    );
    assertEquals(
      f.target.state.player?.state,
      newer === 'pause' ? 'paused' : 'playing',
    );
    f.local.reset();
  });
}

Deno.test('Start over stopped retained episode prepares zero rather than resuming its failed position', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    () => {},
    undefined,
    {},
  );
  const actions = restartActions(f);
  await startLocalEpisode(f);
  f.samplePosition(12000);
  f.audioEvent('error');
  assertEquals(f.target.state.player?.state, 'stopped');
  const restarting = actions.startOver(podcastEpisode, show);
  await finishEpisodeCommand(f, restarting);
  assertEquals(f.target.position(f.clock.now()), 0);
  assertEquals(f.target.state.player?.state, 'playing');
  f.local.reset();
});

Deno.test('Start over fresh preparation cannot be decided by an older held progress read', async () => {
  const older = Promise.withResolvers<Episode>();
  let reads = 0;
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {
      read: () =>
        ++reads === 1 ? older.promise : Promise.resolve({
          ...podcastEpisode,
          progress: { positionMs: 0, isPlayed: false, changedAtMs: 100 },
        }),
    },
  );
  const stale = f.progress.prepare(
    podcastEpisode,
    new AbortController().signal,
  );
  const restarting = restartActions(f).startOver(podcastEpisode, show);
  await finishEpisodeCommand(f, restarting);
  assertEquals(reads, 2);
  assertEquals(f.target.position(f.clock.now()), 0);
  older.resolve({
    ...podcastEpisode,
    progress: { positionMs: 44000, isPlayed: false, changedAtMs: 1 },
  });
  await stale;
  assertEquals(f.target.position(f.clock.now()), 0);
  f.local.reset();
});

Deno.test('Start over real podcast shared refresh cannot supply Play preparation after zero receipt', async () => {
  const io = playbackFixture();
  const podcasts = createPodcasts({
    ...io,
    account: () => ({ id: 'person' }) as Me,
    server: () => ({ api: { features: ['podcast-progress'] } }) as Server,
  });
  const path = `/podcast-episodes/${podcastEpisode.id}`;
  const visible = podcasts.openEpisode(podcastEpisode.id);
  const older = io.take(path);
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {
      read: podcasts.episode,
      publish: podcasts.publishProgress,
    },
  );
  f.holdProgress((request) =>
    request.reply({
      progress: { positionMs: 0, isPlayed: false, changedAtMs: f.clock.now() },
    })
  );
  const selecting = restartActions(f).startOver(podcastEpisode, show);
  for (let i = 0; i < 10; i++) await settled();
  assertEquals(f.progressWrites[0].body, { positionMs: 0 });
  const fresh = io.take(path);
  assertEquals(older.options.signal?.aborted, false);
  assertEquals(
    io.calls,
    [],
    'Play owns a new direct point read, not the older shared read',
  );
  fresh.reply({
    episode: {
      ...podcastEpisode,
      progress: { positionMs: 0, isPlayed: false, changedAtMs: f.clock.now() },
    },
  });
  await finishEpisodeCommand(f, selecting);
  assertEquals(f.target.position(f.clock.now()), 0);
  assertEquals(f.playing, true);
  const published = Promise.withResolvers<void>();
  const unwatch = visible.subscribeData((data) => {
    if (data) published.resolve();
  });
  older.reply({
    episode: {
      ...podcastEpisode,
      progress: { positionMs: 44000, isPlayed: false, changedAtMs: 1 },
    },
  });
  await published.promise;
  unwatch();
  assertEquals(f.target.position(f.clock.now()), 0);
  assertEquals(visible.state.data?.progress?.positionMs, 0);
  visible.dispose();
  f.local.reset();
});

for (const state of ['playing', 'paused'] as const) {
  Deno.test(`Start over preserves the ${state} occurrence and checkpoints its actual zero seek`, async () => {
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    await startLocalEpisode(f);
    f.samplePosition(12000);
    if (state === 'paused') await f.target.command('pause');
    const entry = f.target.state.player?.current?.entryId;
    const reads = f.progressReads.length;
    await finishEpisodeCommand(
      f,
      restartActions(f).startOver(podcastEpisode, show),
    );
    assertEquals(f.target.state.player?.current?.entryId, entry);
    assertEquals(f.target.state.player?.state, 'playing');
    assertEquals(f.target.position(f.clock.now()), 0);
    assertEquals(f.progressReads.length, reads);
    assertEquals(f.progressWrites.at(-1)?.body, { positionMs: 0 });
    f.local.reset();
  });
}

Deno.test('Start over zero lifetime is withdrawn by a newer download-first Play without self-cancelling admission', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  const zero = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const owner = createEpisodePlayback({
    events: f.events,
    capture: () => ({
      id: 'this-browser',
      play: f.local.playEpisode,
      startOver: f.local.startOverEpisode,
    }),
    download: () => ready.promise,
    read: (id) => Promise.resolve({ ...podcastEpisode, id }),
    reportError(error) {
      throw error;
    },
  });
  f.onIntent(owner.cancelPlayer);
  await startLocalEpisode(f, { ...podcastEpisode, id: 'outgoing' });
  f.holdProgress((request) => {
    void zero.promise.then(() =>
      request.reply({
        progress: { changedAtMs: 100, positionMs: 0, isPlayed: false },
      })
    );
  });
  const restarting = owner.startOver(
    podcastEpisode,
    show,
    new AbortController().signal,
  );
  const newer = owner.play({
    ...podcastEpisode,
    id: 'download',
    streamUrl: null,
    status: 'new',
  }, show);
  zero.resolve();
  await restarting;
  assertEquals(f.target.state.player?.current?.entryId, 'episode-outgoing');
  ready.resolve();
  await finishEpisodeCommand(f, newer);
  assertEquals(f.target.state.player?.current?.entryId, 'episode-download');
  // Its own notification on both handoffs must not cancel the admitted command.
  await finishEpisodeCommand(
    f,
    owner.startOver(podcastEpisode, show, new AbortController().signal),
  );
  assertEquals(f.target.state.player?.current?.entryId, 'episode-episode');
  assertEquals(f.target.position(f.clock.now()), 0);
  owner.dispose();
  f.local.reset();
});

for (const current of [false, true]) {
  Deno.test(`Start over removal readiness reaches fresh actual audio for ${current ? 'current' : 'noncurrent'} episode`, async () => {
    let replaced = false;
    let downloaded = false;
    const fresh = () => ({ ...podcastEpisode, streamUrl: '/replacement-copy' });
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {
        read: () => Promise.resolve(replaced ? fresh() : podcastEpisode),
      },
    );
    const deleted = Promise.withResolvers<void>();
    const owner = createEpisodePlayback({
      events: f.events,
      capture: () => ({
        id: 'this-browser',
        play: f.local.playEpisode,
        startOver: f.local.startOverEpisode,
      }),
      remove: () => deleted.promise,
      download() {
        downloaded = true;
        return Promise.resolve();
      },
      read: () =>
        Promise.resolve(
          downloaded ? fresh() : {
            ...podcastEpisode,
            streamUrl: null,
            status: 'deleted',
          },
        ),
      reportError(error) {
        throw error;
      },
    });
    f.onIntent(owner.cancelPlayer);
    if (current) {
      await startLocalEpisode(f);
      await f.target.command('pause');
    }
    const removal = owner.remove(
      podcastEpisode.id,
      new AbortController().signal,
    );
    const starting = owner.startOver(
      podcastEpisode,
      show,
      new AbortController().signal,
    );
    for (let i = 0; i < 8; i++) await settled();
    assertEquals(f.target.state.player?.state, current ? 'paused' : 'stopped');
    assertEquals(f.target.state.busy, false);
    replaced = true;
    deleted.resolve();
    await finishEpisodeCommand(
      f,
      Promise.all([removal, starting]).then(() => {}),
    );
    assertEquals(downloaded, true);
    assertEquals(
      new URL(f.audioUrl!).pathname,
      '/music/api/v1/replacement-copy',
    );
    assertEquals(f.target.position(f.clock.now()), 0);
    owner.dispose();
    f.local.reset();
  });
}

for (const command of ['play', 'startOver'] as const) {
  Deno.test(`episode removal withdraws ${command} even after handoff into held player preparation`, async () => {
    const held = Promise.withResolvers<Episode>();
    let reads = 0;
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {
        read: () => {
          reads++;
          return held.promise;
        },
      },
    );
    let removed = false;
    const owner = createEpisodePlayback({
      events: f.events,
      capture: () => ({
        id: 'this-browser',
        play: f.local.playEpisode,
        startOver: f.local.startOverEpisode,
      }),
      download: () => Promise.resolve(),
      remove: () => {
        removed = true;
        return Promise.resolve();
      },
      read: () => Promise.resolve(podcastEpisode),
      reportError(error) {
        throw error;
      },
    });
    f.onIntent(owner.cancelPlayer);
    const selecting = command === 'play'
      ? owner.play(podcastEpisode, show)
      : owner.startOver(podcastEpisode, show, new AbortController().signal);
    for (let i = 0; i < 10; i++) await settled();
    assertEquals(reads, 1);
    await owner.remove(podcastEpisode.id, new AbortController().signal);
    assertEquals(removed, true);
    held.resolve(podcastEpisode);
    await finishEpisodeCommand(f, selecting);
    assertEquals(f.audioUrl, undefined);
    assertEquals(f.target.state.player?.state, 'stopped');
    owner.dispose();
    f.local.reset();
  });
}

Deno.test('Start over target-mode abort cancels its stream probe and releases starting audio without resetting the player', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  const actions = restartActions(f);
  const head = f.holdHead();
  const starting = actions.startOver(podcastEpisode, show);
  for (let i = 0; i < 12; i++) await settled();
  f.clock.tick(150);
  const request = await head;
  assertEquals(f.target.state.player?.state, 'starting');
  actions.reset();
  assertEquals(request.options.signal?.aborted, true);
  assertEquals(f.playing, false);
  assertEquals(f.target.state.player?.state, 'stopped');
  request.reply(undefined, { 'Accept-Ranges': 'bytes' });
  await starting;
  assertEquals(f.audioUrl, undefined);
  await startLocalEpisode(f);
  assertEquals(f.playing, true, 'a subsequent selection can acquire audio');
  f.local.reset();
});

for (const boundary of ['zero', 'read'] as const) {
  for (
    const change of [
      'pause',
      'play',
      'seek',
      'session',
      'target-mode',
      'pagehide',
    ] as const
  ) {
    Deno.test(`Start over held ${boundary} cannot continue after ${change}`, async () => {
      const held = Promise.withResolvers<Episode>();
      let blocked = false;
      const f = await localQueueFixture(
        undefined,
        undefined,
        undefined,
        undefined,
        {
          read: (id) =>
            blocked && id === podcastEpisode.id
              ? held.promise
              : Promise.resolve({ ...podcastEpisode, id }),
        },
      );
      await startLocalEpisode(f, { ...podcastEpisode, id: 'outgoing' });
      const actions = restartActions(f);
      const zero = Promise.withResolvers<void>();
      if (boundary === 'zero') {
        f.holdProgress((request) => {
          void zero.promise.then(() =>
            request.reply({
              progress: { changedAtMs: 100, positionMs: 0, isPlayed: false },
            })
          );
        });
      } else blocked = true;
      const restarting = actions.startOver(podcastEpisode, show);
      for (let i = 0; i < 8; i++) await settled();
      let replacement: Promise<unknown> = Promise.resolve();
      if (change === 'pause') replacement = f.target.command('pause');
      if (change === 'seek') replacement = f.target.seek(5000);
      if (change === 'play') {
        replacement = f.local.playEpisode(
          { ...podcastEpisode, id: 'newer' },
          show,
        );
      }
      if (change === 'session') f.api.advanceGeneration();
      if (change === 'target-mode') actions.reset();
      if (change === 'pagehide') {
        actions.reset();
        replacement = f.local.pageHide();
      }
      zero.resolve();
      held.resolve({
        ...podcastEpisode,
        progress: { changedAtMs: 100, positionMs: 0, isPlayed: false },
      });
      await finishEpisodeCommand(
        f,
        Promise.all([restarting, replacement]).then(() => {}),
      );
      assertEquals(
        f.target.state.player?.current?.entryId,
        change === 'play' ? 'episode-newer' : 'episode-outgoing',
      );
      if (change === 'pause') {
        assertEquals(f.target.state.player?.state, 'paused');
      }
      f.local.reset();
    });
  }
}

const podcastEpisode = {
  id: 'episode',
  podcastId: 'show',
  title: 'A finite episode',
  durationMs: 90000,
  status: 'completed',
  streamUrl: '/podcast-episodes/episode/stream',
  artwork: null,
} as Episode;
const show = { id: 'show', title: 'Signal Path' } as Podcast;

async function startLocalEpisode(
  f: Awaited<ReturnType<typeof localQueueFixture>>,
  value = podcastEpisode,
  fresh = false,
) {
  const play = f.local.playEpisode(value, show, undefined, fresh);
  await settled();
  await settled();
  await settled();
  f.clock.tick(150);
  await play;
}

for (const kind of ['song', 'episode'] as const) {
  for (const direct of [true, false]) {
    for (const resumed of [false, true]) {
      for (const boundary of ['HEAD', 'play'] as const) {
        if (kind === 'song' && resumed && boundary === 'HEAD') continue;
        Deno.test(`startup desired position ${kind} direct=${direct} resumed=${resumed} held ${boundary} starts actual audio at last seek`, async () => {
          const f = await localQueueFixture(
            undefined,
            undefined,
            undefined,
            undefined,
            {},
          );
          const owner = createEpisodePlayback({
            events: f.events,
            capture: () => ({
              id: 'this-browser',
              play: f.local.playEpisode,
              startOver: f.local.startOverEpisode,
            }),
            download: () => Promise.resolve(),
            read: () => Promise.resolve(podcastEpisode),
            reportError(error) {
              throw error;
            },
          });
          f.onIntent(owner.cancelPlayer);
          try {
            if (resumed) {
              const initialHead = f.holdHead();
              const first = kind === 'episode'
                ? f.local.playEpisode(podcastEpisode, show, undefined, true)
                : f.target.command('play');
              for (let i = 0; i < 12; i++) await settled();
              f.clock.tick(150);
              (await initialHead).reply(
                undefined,
                direct
                  ? { 'Accept-Ranges': 'bytes' }
                  : { 'X-Content-Duration': '90' },
              );
              await first;
              f.samplePosition(5000);
              await f.target.command('pause');
            }
            const head = !(kind === 'song' && resumed)
              ? f.holdHead()
              : undefined;
            const playGate = boundary === 'play' ? f.holdPlay() : undefined;
            const loadCount = f.loads.length;
            const playing = kind === 'episode' && !resumed
              ? owner.play(podcastEpisode, show)
              : f.target.command('play');
            for (let i = 0; i < 12; i++) await settled();
            f.clock.tick(150);
            const request = head ? await head : undefined;
            if (boundary === 'play') {
              request?.reply(
                undefined,
                direct
                  ? { 'Accept-Ranges': 'bytes' }
                  : { 'X-Content-Duration': '90' },
              );
            }
            for (let i = 0; i < 12; i++) await settled();
            const firstSeek = f.target.seek(12750);
            const lastSeek = f.target.seek(23750);
            if (boundary === 'HEAD') {
              request?.reply(
                undefined,
                direct
                  ? { 'Accept-Ranges': 'bytes' }
                  : { 'X-Content-Duration': '90' },
              );
            }
            playGate?.resolve();
            await Promise.all([playing, firstSeek, lastSeek]);
            const target = direct ? 23750 : 23000;
            assertEquals(f.playing, true);
            assertEquals(f.target.state.player?.state, 'playing');
            assertEquals(f.target.state.busy, false);
            assertExists(f.audioUrl);
            assertEquals(f.target.position(f.clock.now()), target);
            assertEquals(
              f.nativePosition +
                Number(new URL(f.audioUrl).searchParams.get('startMs') ?? 0),
              target,
            );
            if (request) {
              assertEquals(request.options.signal?.aborted, false);
              if (boundary === 'HEAD') {
                const firstLoad = f.loads[loadCount];
                assertEquals(
                  firstLoad.position +
                    Number(
                      new URL(firstLoad.url).searchParams.get('startMs') ?? 0,
                    ),
                  target,
                  'a held probe must load the desired target first',
                );
              }
            }
            if (kind === 'episode') {
              assertEquals(f.progressWrites.at(-1)?.body, {
                positionMs: target,
              });
            }
          } finally {
            owner.reset();
            f.dispose();
          }
        });
      }
    }
  }
}

Deno.test('startup desired position invalid seeks do not cancel startup', async () => {
  const f = await localQueueFixture();
  try {
    const head = f.holdHead();
    const playing = f.target.command('play');
    f.clock.tick(150);
    const request = await head;
    const invalid = [f.target.seek(NaN), f.target.seek(Infinity)];
    request.reply(undefined, { 'Accept-Ranges': 'bytes' });
    await Promise.all([playing, ...invalid]);
    assertEquals(request.options.signal?.aborted, false);
    assertEquals(f.playing, true);
    assertEquals(f.target.state.player?.state, 'playing');
  } finally {
    f.dispose();
  }
});

for (const kind of ['song', 'episode'] as const) {
  for (const direct of [true, false]) {
    for (const boundary of ['HEAD', 'play'] as const) {
      Deno.test(`startup desired position ${kind} direct=${direct} held ${boundary} keeps the last seek when Pause cancels the start`, async () => {
        const f = await localQueueFixture(
          undefined,
          undefined,
          undefined,
          undefined,
          {},
        );
        const headers: HeadersInit = direct
          ? { 'Accept-Ranges': 'bytes' }
          : { 'X-Content-Duration': '90' };
        async function start(play: () => Promise<void>) {
          const head = f.holdHead();
          const playing = play();
          for (let i = 0; i < 12; i++) await settled();
          f.clock.tick(150);
          return { request: await head, playing };
        }
        try {
          const gate = boundary === 'play' ? f.holdPlay() : undefined;
          const { request, playing } = await start(() =>
            kind === 'episode'
              ? f.local.playEpisode(podcastEpisode, show, undefined, true)
              : f.target.command('play')
          );
          if (gate) request.reply(undefined, headers);
          for (let i = 0; i < 12; i++) await settled();
          assertEquals(f.target.state.player?.state, 'starting');
          await f.target.seek(12750);
          await f.target.seek(23750);
          await f.target.command('pause');
          request.reply(undefined, headers);
          gate?.reject(new DOMException('Paused', 'AbortError'));
          await playing;
          const target = gate && !direct ? 23000 : 23750;
          assertEquals(f.playing, false);
          assertEquals(f.target.state.player?.state, 'paused');
          assertEquals(f.target.position(f.clock.now()), target);
          assertEquals(f.target.state.player?.positionMs, target);
          // The song's audio stays loaded once it was; an episode loads again.
          if (gate && kind === 'song') await f.target.command('play');
          else {
            const again = await start(() => f.target.command('play'));
            again.request.reply(undefined, headers);
            await again.playing;
          }
          assertEquals(f.playing, true);
          assertExists(f.audioUrl);
          assertEquals(
            f.nativePosition +
              Number(new URL(f.audioUrl).searchParams.get('startMs') ?? 0),
            direct ? target : 23000,
          );
        } finally {
          f.dispose();
        }
      });
    }
  }
}

for (const boundary of ['HEAD', 'play'] as const) {
  for (const leaving of ['hidden', 'closed'] as const) {
    Deno.test(`startup desired position of a resumed episode is saved when the page is ${leaving}, held ${boundary}`, async () => {
      const f = await localQueueFixture(
        undefined,
        undefined,
        undefined,
        undefined,
        {},
      );
      try {
        await startLocalEpisode(f);
        f.samplePosition(5000);
        await f.target.command('pause');
        const before = f.progressWrites.length;
        const head = f.holdHead();
        const gate = boundary === 'play' ? f.holdPlay() : undefined;
        const playing = f.target.command('play');
        for (let i = 0; i < 12; i++) await settled();
        f.clock.tick(150);
        const request = await head;
        if (gate) request.reply(undefined, { 'Accept-Ranges': 'bytes' });
        for (let i = 0; i < 12; i++) await settled();
        await f.target.seek(12750);
        await f.target.seek(23750);
        assertEquals(f.progressWrites.length, before);
        const closing = leaving === 'closed' ? f.local.pageHide() : undefined;
        if (!closing) f.local.pageHidden();
        assertEquals(f.progressWrites.slice(before), [
          { body: { positionMs: 23750 }, keepalive: true },
        ]);
        request.reply(undefined, { 'Accept-Ranges': 'bytes' });
        gate?.resolve();
        await playing;
        await closing;
        for (let i = 0; i < 12; i++) await settled();
        // A hidden page plays on, at the sought place, and saves it once.
        assertEquals(f.playing, leaving === 'hidden');
        assertEquals(f.progressWrites.length, before + 1);
        if (leaving === 'hidden') {
          assertEquals(f.nativePosition, 23750);
          f.samplePosition(25000);
          f.local.pageHidden();
          assertEquals(f.progressWrites.at(-1), {
            body: { positionMs: 25000 },
            keepalive: true,
          });
        }
      } finally {
        f.dispose();
      }
    });
  }
}

Deno.test('startup desired position of a song is saved in the queue when the page closes', async () => {
  const f = await localQueueFixture();
  try {
    const head = f.holdHead();
    const playing = f.target.command('play');
    for (let i = 0; i < 12; i++) await settled();
    f.clock.tick(150);
    const request = await head;
    await f.target.seek(23750);
    const closing = f.local.pageHide();
    request.reply(undefined, { 'Accept-Ranges': 'bytes' });
    await Promise.all([playing, closing]);
    assertEquals(f.serverQueue.positionMs, 23750);
    assertEquals(f.playing, false);
  } finally {
    f.dispose();
  }
});

Deno.test('startup desired position saves the last seek of a resumed episode when Pause cancels the start', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    await startLocalEpisode(f);
    f.samplePosition(5000);
    await f.target.command('pause');
    const saved = f.progressWrites.length;
    const head = f.holdHead();
    const playing = f.target.command('play');
    for (let i = 0; i < 12; i++) await settled();
    f.clock.tick(150);
    const request = await head;
    await f.target.seek(23750);
    await f.target.command('pause');
    request.reply(undefined, { 'Accept-Ranges': 'bytes' });
    await playing;
    for (let i = 0; i < 12; i++) await settled();
    assertEquals(f.playing, false);
    assertEquals(f.progressWrites.slice(saved).map((w) => w.body), [
      { positionMs: 23750 },
    ]);
  } finally {
    f.dispose();
  }
});

for (const when of ['before Pause', 'after Pause'] as const) {
  Deno.test(`startup desired position of a first start sought ${when} is saved by the next Play, not before`, async () => {
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    try {
      const head = f.holdHead();
      const playing = f.local.playEpisode(podcastEpisode, show);
      for (let i = 0; i < 12; i++) await settled();
      f.clock.tick(150);
      const request = await head;
      if (when === 'before Pause') await f.target.seek(23750);
      await f.target.command('pause');
      request.reply(undefined, { 'Accept-Ranges': 'bytes' });
      await playing;
      if (when === 'after Pause') await f.target.seek(23750);
      for (let i = 0; i < 12; i++) await settled();
      assertEquals(f.progressWrites, [], 'nothing was heard yet');
      await finishEpisodeCommand(f, f.target.command('play'));
      assertEquals(f.progressWrites.map((w) => w.body), [
        { positionMs: 23750 },
      ]);
      // It counts once, and not for the next episode.
      await f.target.command('pause');
      await startLocalEpisode(f, { ...podcastEpisode, id: 'next' });
      assertEquals(f.progressWrites.length, 1);
    } finally {
      f.dispose();
    }
  });
}

for (const kind of ['song', 'episode'] as const) {
  Deno.test(`startup desired position ${kind} still yields to Pause and later paused seeking never starts audio`, async () => {
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    try {
      const head = f.holdHead();
      const playing = kind === 'episode'
        ? f.local.playEpisode(podcastEpisode, show, undefined, true)
        : f.target.command('play');
      for (let i = 0; i < 12; i++) await settled();
      f.clock.tick(150);
      const request = await head;
      await f.target.seek(12750);
      await f.target.command('pause');
      request.reply(undefined, { 'Accept-Ranges': 'bytes' });
      await playing;
      assertEquals(request.options.signal?.aborted, true);
      assertEquals(f.playing, false);
      assertEquals(f.target.state.player?.state, 'paused');
      assertEquals(f.audioUrl, undefined);
      assertEquals(f.progressWrites, []);
      await f.target.seek(23750);
      assertEquals(f.playing, false);
      assertEquals(f.target.state.player?.state, 'paused');
      assertEquals(f.audioUrl, undefined);
      assertEquals(f.target.position(f.clock.now()), 23750);
    } finally {
      f.dispose();
    }
  });
}

Deno.test('startup desired position interrupted initial episode restart awaits zero receipt before actual play', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    f.progressReply({
      ...podcastEpisode,
      progress: { positionMs: 22000, isPlayed: false, changedAtMs: 1 },
    });
    const head = f.holdHead();
    const playing = f.local.playEpisode(podcastEpisode, show);
    for (let i = 0; i < 12; i++) await settled();
    f.clock.tick(150);
    const request = await head;
    await f.target.command('pause');
    request.reply(undefined, { 'Accept-Ranges': 'bytes' });
    await playing;
    let zero: Parameters<Parameters<typeof f.holdProgress>[0]>[0] | undefined;
    f.holdProgress((request) => {
      zero = request;
    });
    const restarting = f.local.startOverEpisode(podcastEpisode, show);
    for (let i = 0; i < 12; i++) await settled();
    assertEquals(f.progressWrites.map((w) => w.body), [{ positionMs: 0 }]);
    assertEquals(f.playing, false);
    assertEquals(f.audioUrl, undefined);
    assertExists(zero);
    zero.reply({ progress: { changedAtMs: 2 } });
    await finishEpisodeCommand(f, restarting);
    assertEquals(f.playing, true);
    assertEquals(f.nativePosition, 0);
    await f.target.command('pause');
    assertEquals(f.progressWrites.map((w) => w.body), [{ positionMs: 0 }]);
  } finally {
    f.dispose();
  }
});

for (const event of ['ended', 'error'] as const) {
  for (const result of ['resolve', 'reject'] as const) {
    Deno.test(`startup selection prepare preserves A ${event} before B ${result}`, async () => {
      const read = Promise.withResolvers<Episode>();
      let signal: AbortSignal | undefined;
      const errors: unknown[] = [];
      const f = await localQueueFixture(
        undefined,
        undefined,
        (error) => errors.push(error),
        undefined,
        {
          read(id, at) {
            if (id === 'B') {
              signal = at;
              return read.promise;
            }
            return Promise.resolve(podcastEpisode);
          },
        },
      );
      try {
        await startLocalEpisode(f);
        f.samplePosition(12000);
        const selecting = f.local.playEpisode(
          { ...podcastEpisode, id: 'B' },
          show,
        );
        // Observe any rejection before releasing the fake read.
        const settledSelection = selecting.then(
          () => undefined,
          (error) => error,
        );
        for (let i = 0; i < 12; i++) await settled();
        assertExists(signal);
        f.nativePause();
        f.audioEvent(event);
        await settled();
        assertEquals(f.target.state.player?.state, 'stopped');
        assertEquals(f.playing, false);
        assertEquals(f.audioUrl, undefined);
        assertEquals(signal.aborted, true);
        const expected = [
          event === 'ended' ? { isPlayed: true } : { positionMs: 12000 },
        ];
        assertEquals(f.progressWrites.map((w) => w.body), expected);
        if (result === 'resolve') read.resolve({ ...podcastEpisode, id: 'B' });
        else read.reject(new Error('B read failed'));
        await settledSelection;
        assertEquals(f.target.state.player?.state, 'stopped');
        assertEquals(f.playing, false);
        assertEquals(f.audioUrl, undefined);
        assertEquals(f.progressWrites.map((w) => w.body), expected);
        assertEquals(errors.length, event === 'error' ? 1 : 0);
      } finally {
        f.dispose();
      }
    });
  }
}

async function playSong(f: Awaited<ReturnType<typeof localQueueFixture>>) {
  const play = f.target.command('play');
  for (let i = 0; i < 12; i++) await settled();
  f.clock.tick(150);
  await play;
  assertEquals(f.target.state.player?.state, 'playing');
}

async function settleAll() {
  for (let i = 0; i < 24; i++) await settled();
}

Deno.test('outside pause of a song counts as Pause: shown, reported, saved, and Play goes on', async () => {
  const f = await localQueueFixture();
  try {
    await playSong(f);
    const loads = f.loads.length;
    f.samplePosition(28000);
    f.outsidePause();
    await settleAll();
    assertEquals(f.target.state.player?.state, 'paused');
    assertEquals(f.target.state.player?.positionMs, 28000);
    assertEquals(f.serverQueue.positionMs, 28000);
    assertObjectMatch(f.reports.at(-1) as Record<string, unknown>, {
      state: 'paused',
      positionMs: 28000,
    });
    const writes = f.writes.length;
    f.clock.tick(60000);
    await settleAll();
    assertEquals(f.writes.length, writes, 'a paused song saves nothing more');
    await playSong(f);
    assertEquals(f.playing, true);
    assertEquals(f.nativePosition, 28000);
    assertEquals(f.loads.length, loads, 'the same audio goes on');
  } finally {
    f.dispose();
  }
});

Deno.test('outside pause of an episode saves the place of the person and leaves the audio to other tabs', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    await startLocalEpisode(f);
    const queue = structuredClone(f.serverQueue);
    f.samplePosition(28000);
    f.outsidePause();
    await settleAll();
    assertEquals(f.target.state.player?.state, 'paused');
    assertEquals(f.progressWrites.map((w) => w.body), [{ positionMs: 28000 }]);
    assertEquals(f.serverQueue, queue);
    assertEquals(await peerCanClaim(f), true);
    const play = f.target.command('play');
    await finishEpisodeCommand(f, play);
    assertEquals(f.target.state.player?.state, 'playing');
    assertEquals(f.nativePosition, 28000);
  } finally {
    f.dispose();
  }
});

for (const kind of ['song', 'episode', 'station'] as const) {
  Deno.test(`outside play after an outside pause shows the ${kind} playing without loading it again`, async () => {
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    try {
      if (kind === 'song') await playSong(f);
      else if (kind === 'episode') await startLocalEpisode(f);
      else {
        const play = f.local.playStation(station);
        await finishEpisodeCommand(f, play);
      }
      f.samplePosition(28000);
      f.outsidePause();
      await settleAll();
      assertEquals(f.target.state.player?.state, 'paused');
      const loads = f.loads.length;
      const url = f.audioUrl;
      assertExists(url, 'the browser can only go on with a source');
      f.outsidePlay();
      await settleAll();
      f.clock.tick(150);
      await settleAll();
      assertEquals(f.target.state.player?.state, 'playing');
      assertEquals(f.playing, true);
      assertEquals([f.loads.length, f.audioUrl], [loads, url]);
      assertEquals(await peerCanClaim(f), false, 'it holds the audio again');
      if (kind !== 'station') {
        f.samplePosition(45000);
        f.clock.tick(15000);
        await settleAll();
        assertEquals(
          kind === 'song'
            ? f.serverQueue.positionMs
            : f.progressWrites.at(-1)?.body,
          kind === 'song' ? 45000 : { positionMs: 45000 },
          'the place is saved again while it plays',
        );
      }
      await f.target.command('pause');
      assertEquals(f.target.state.player?.state, 'paused');
      assertEquals(f.playing, false);
    } finally {
      f.dispose();
    }
  });
}

Deno.test('outside play yields to a tab which plays meanwhile, and to a second outside pause', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    await startLocalEpisode(f);
    f.outsidePause();
    await settleAll();
    f.outsidePlay();
    await settleAll();
    f.outsidePause();
    f.clock.tick(150);
    await settleAll();
    assertEquals(f.target.state.player?.state, 'paused');
    assertEquals(f.playing, false);
    assertEquals(await peerCanClaim(f), true);
    const peer = createPlaybackLeadership(f.channel(), 'z', f.clock, () => {});
    const claiming = peer.acquire();
    await settled();
    f.clock.tick(150);
    assertEquals(await claiming, true);
    f.outsidePlay();
    await settleAll();
    f.clock.tick(150);
    await settleAll();
    assertEquals(f.target.state.player?.state, 'paused');
    assertEquals(f.playing, false, 'only one tab is heard');
    peer.close();
  } finally {
    f.dispose();
  }
});

Deno.test('outside play does not cancel the episode which the person chose meanwhile', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    await startLocalEpisode(f);
    f.outsidePause();
    await settleAll();
    const chosen = { ...podcastEpisode, id: 'chosen', title: 'Chosen' };
    const choosing = f.local.playEpisode(chosen, show);
    f.outsidePlay();
    await settleAll();
    f.progressReply(chosen);
    await finishEpisodeCommand(f, choosing);
    const current = f.target.state.player?.current;
    assertEquals(current?.kind === 'episode' && current.episode.id, 'chosen');
    assertEquals(f.target.state.player?.state, 'playing');
  } finally {
    f.dispose();
  }
});

Deno.test('outside play of something that is stopped is silenced', async () => {
  const f = await localQueueFixture();
  try {
    f.outsidePlay();
    await settleAll();
    assertEquals(f.playing, false);
    assertEquals(f.target.state.player?.state, 'stopped');
  } finally {
    f.dispose();
  }
});

for (const kind of ['song', 'episode', 'station'] as const) {
  for (const first of ['event', 'rejection'] as const) {
    Deno.test(`outside pause during the start of a ${kind} waits at its place without a message, ${first} first`, async () => {
      const f = await localQueueFixture(
        undefined,
        undefined,
        undefined,
        undefined,
        {},
      );
      try {
        if (kind === 'song') {
          f.publishQueue(['a', 'b'], 0, 22000);
          await settleAll();
        }
        f.progressReply({
          ...podcastEpisode,
          progress: { positionMs: 22000, isPlayed: false, changedAtMs: 1 },
        });
        const held = f.holdPlay();
        const starting = kind === 'song'
          ? f.target.command('play')
          : kind === 'episode'
          ? f.local.playEpisode(podcastEpisode, show)
          : f.local.playStation(station);
        await settleAll();
        f.clock.tick(150);
        await settleAll();
        assertEquals(f.target.state.player?.state, 'starting');
        assertEquals(f.playing, true);
        const interrupted = new DOMException(
          'The play() request was interrupted by a call to pause().',
          'AbortError',
        );
        if (first === 'event') {
          f.outsidePause();
          held.reject(interrupted);
        } else {
          held.reject(interrupted);
          await settleAll();
          f.outsidePause();
        }
        // A message would reject here: the fixture throws reported errors.
        await starting;
        await settleAll();
        assertEquals(f.target.state.player?.state, 'paused');
        assertEquals(f.target.state.busy, false);
        assertEquals(f.playing, false);
        assertEquals(
          f.target.state.player?.positionMs,
          kind === 'station' ? 0 : 22000,
        );
        const play = f.target.command('play');
        await finishEpisodeCommand(f, play);
        assertEquals(f.target.state.player?.state, 'playing');
        if (kind !== 'station') assertEquals(f.nativePosition, 22000);
      } finally {
        f.dispose();
      }
    });
  }
}

Deno.test('the shown queue of this browser keeps its drag and its rows while the player changes', async () => {
  const f = await localQueueFixture();
  try {
    const { queue } = f.target;
    await queue.show('local');
    const [row] = queue.state.page!.items;
    assertEquals(queue.beginDrag(row.entryId), true);
    await queue.more();
    const { limit } = queue.state.page!;
    // The app shows it again whenever something about the player changes.
    await queue.show('local');
    assertEquals(queue.state.dragging, row.entryId);
    assertEquals(queue.state.page!.limit, limit);
    await queue.show(null);
    assertEquals(queue.state.dragging, null);
  } finally {
    f.dispose();
  }
});

for (const moved of [false, true]) {
  Deno.test(`reduction idle system pause without observation saves ${moved ? 'one real movement' : 'no unchanged sample'}`, async () => {
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    try {
      await startLocalEpisode(f);
      f.samplePosition(5000);
      f.local.pageHidden();
      await settled();
      assertEquals(f.progressWrites.map((w) => w.body), [{ positionMs: 5000 }]);
      if (moved) f.samplePosition(6056);
      f.nativePause();
      f.progress.observe('episode', {
        positionMs: 62000,
        changedAtMs: 2000,
        isPlayed: false,
      });
      assertEquals(f.playing, false);
      assertEquals(f.target.state.player?.state, 'playing');
      f.clock.tick(15000);
      await settled();
      const expected = moved
        ? [{ positionMs: 5000 }, { positionMs: 6056 }]
        : [{ positionMs: 5000 }];
      assertEquals(f.progressWrites.map((w) => w.body), expected);
      f.local.pageHidden();
      await settled();
      assertEquals(f.progressWrites.map((w) => w.body), expected);
      assertEquals(f.target.state.player?.state, 'playing');
      await f.local.pageHide();
      assertEquals(f.progressWrites.map((w) => w.body), expected);
    } finally {
      f.dispose();
    }
  });
}

for (
  const boundary of ['end', 'error', 'focus', 'source', 'reset', 'generation']
) {
  Deno.test(`idle ${boundary} retires movement before hidden and close`, async () => {
    const failures: unknown[] = [];
    const f = await localQueueFixture(
      undefined,
      undefined,
      (error) => failures.push(error),
      undefined,
      {},
    );
    try {
      await startLocalEpisode(f);
      f.samplePosition(6056);
      if (boundary === 'end') {
        f.audioEvent('ended');
      } else if (boundary === 'error') {
        f.audioEvent('error');
      } else if (boundary === 'focus') {
        const peer = f.channel();
        peer.post({ kind: 'held', id: '0' });
        await settled();
        peer.close();
      } else if (boundary === 'source') {
        await f.local.playStation(station);
      } else if (boundary === 'reset') f.local.reset();
      else f.api.advanceGeneration();
      await settled();
      const expected = boundary === 'end'
        ? [{ isPlayed: true }]
        : boundary === 'reset' || boundary === 'generation'
        ? []
        : [{ positionMs: 6056 }];
      assertEquals(f.progressWrites.map((w) => w.body), expected);
      f.samplePosition(6106);
      f.local.pageHidden();
      await f.local.pageHide();
      assertEquals(f.progressWrites.map((w) => w.body), expected);
      assertEquals(failures.length, boundary === 'error' ? 1 : 0);
    } finally {
      f.dispose();
    }
  });
}

Deno.test('idle Start over zero survives later paused native clock drift', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    await startLocalEpisode(f);
    await f.target.command('pause');
    const restarting = f.local.startOverEpisode(podcastEpisode, show);
    await finishEpisodeCommand(f, restarting);
    await f.target.command('pause');
    await settled();
    f.samplePosition(50);
    f.local.pageHidden();
    await f.local.pageHide();
    assertEquals(f.progressWrites.map((w) => w.body), [{ positionMs: 0 }]);
  } finally {
    f.dispose();
  }
});

Deno.test('progress playback reads a downloaded new selection once and keeps same-current live pause/Play', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    f.progressReply({
      ...podcastEpisode,
      progress: { positionMs: 12000, isPlayed: false, changedAtMs: 1 },
    });
    await startLocalEpisode(f);
    assertEquals(f.progressReads, ['episode']);
    assertEquals(f.target.position(f.clock.now()), 12000);
    f.samplePosition(15000);
    await f.target.command('pause');
    f.progressReply({
      ...podcastEpisode,
      progress: { positionMs: 40000, isPlayed: false, changedAtMs: 999999 },
    });
    f.clock.tick(30000);
    assertEquals(f.progressWrites.map((w) => w.body), [{ positionMs: 15000 }]);
    const resume = f.target.command('play');
    f.clock.tick(150);
    await resume;
    assertEquals(f.target.position(f.clock.now()), 15000);
    assertEquals(f.progressReads, ['episode']);
    await f.target.command('pause');
    await startLocalEpisode(f);
    assertEquals(f.target.position(f.clock.now()), 15000);
    assertEquals(f.progressReads, ['episode'], 'same-current row Play is live');
  } finally {
    f.dispose();
  }
});

Deno.test('fresh-read failure preserves the existing source and never starts or writes zero', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    { read: () => Promise.reject(new Error('Fresh read failed')) },
  );
  try {
    const play = f.target.command('play');
    f.clock.tick(150);
    await play;
    await assertRejects(
      () => f.local.playEpisode(podcastEpisode, show),
      Error,
      'Fresh read failed',
    );
    assertEquals(f.target.state.player?.current?.kind, 'song');
    assertEquals(f.playing, true);
    assertEquals(f.progressWrites, []);
    f.samplePosition(5000);
    f.clock.tick(15000);
    await f.savedIdle();
    assertEquals(
      f.savedPosition,
      5000,
      'the preserved song keeps its save cadence',
    );
  } finally {
    f.dispose();
  }
});

Deno.test('Pause withdraws a held progress read without surfacing cancellation as a playback error', async () => {
  const late = Promise.withResolvers<Episode>();
  const reading = Promise.withResolvers<AbortSignal>();
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {
      read(_id, signal) {
        reading.resolve(signal);
        return late.promise;
      },
    },
  );
  try {
    const playing = f.local.playEpisode(podcastEpisode, show);
    const signal = await reading.promise;
    await f.target.command('pause');
    assertEquals(signal.aborted, true);
    late.resolve(podcastEpisode);
    await playing;
    assertEquals(f.target.state.player?.current?.kind, 'song');
    assertEquals(f.playing, false);
    assertEquals(f.progressWrites, []);
  } finally {
    f.dispose();
  }
});

Deno.test('a stream failure after a fresh progress read still rejects through the usual playback error path', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    const head = f.holdHead();
    const playing = f.local.playEpisode(podcastEpisode, show, undefined, true);
    const rejected = assertRejects(() => playing, Error, 'Stream failed');
    await settled();
    f.clock.tick(150);
    (await head).reject(new Error('Stream failed'));
    await rejected;
    assertEquals(f.playing, false);
    assertEquals(f.progressWrites, []);
  } finally {
    f.dispose();
  }
});

Deno.test('download-ready selection reuses its fresh detail and saves cadence, hidden and close without duplicates', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    await startLocalEpisode(f, {
      ...podcastEpisode,
      progress: { positionMs: 5000, isPlayed: false, changedAtMs: 1 },
    }, true);
    assertEquals(f.progressReads, []);
    assertEquals(f.target.position(f.clock.now()), 5000);
    f.samplePosition(6000);
    f.clock.tick(15000);
    await settled();
    f.samplePosition(7000);
    f.local.pageHidden();
    await settled();
    await f.local.pageHide();
    assertEquals(f.progressWrites, [
      { body: { positionMs: 6000 }, keepalive: false },
      { body: { positionMs: 7000 }, keepalive: true },
    ]);
    assertEquals(f.reports, []);
  } finally {
    f.dispose();
  }
});

Deno.test('resuming a transcoded episode cannot save the rounded restore offset as new movement', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    const firstHead = f.holdHead();
    const play = f.local.playEpisode(podcastEpisode, show, undefined, true);
    await settled();
    f.clock.tick(150);
    (await firstHead).reply(undefined, { 'X-Content-Duration': '90' });
    await play;
    f.samplePosition(1500);
    await f.target.command('pause');
    const resumeHead = f.holdHead();
    const resume = f.target.command('play');
    f.clock.tick(150);
    (await resumeHead).reply(undefined, { 'X-Content-Duration': '90' });
    await resume;
    await f.target.command('pause');
    assertEquals(f.progressWrites.map((w) => w.body), [{ positionMs: 1500 }]);
  } finally {
    f.dispose();
  }
});

for (const reset of [false, true]) {
  Deno.test(`pageHide joins the cached real progress close delivery reset=${reset}`, async () => {
    const f = await localQueueFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    try {
      await startLocalEpisode(f);
      let held: Parameters<Parameters<typeof f.holdProgress>[0]>[0] | undefined;
      f.holdProgress((request) => held = request);
      f.samplePosition(28000);
      let completed = false;
      const hiding = f.local.pageHide(false).then(() => completed = true);
      const repeated = f.local.pageHide(false);
      for (let i = 0; i < 16; i++) await settled();
      assertEquals(f.playing, false);
      assertEquals(f.audioUrl, undefined);
      assertEquals(f.progressWrites, [{
        body: { positionMs: 28000 },
        keepalive: true,
      }]);
      assertEquals(
        completed,
        false,
        'audio stop alone is not final save completion',
      );
      assertExists(held);
      if (reset) {
        f.api.advanceGeneration();
        f.local.reset();
      }
      held.reply({
        progress: { positionMs: 28000, isPlayed: false, changedAtMs: 5000 },
      });
      await Promise.all([hiding, repeated]);
      assertEquals(completed, true);
      assertEquals(f.progressWrites.length, 1);
    } finally {
      f.dispose();
    }
  });
}

Deno.test('page return local Play reacquires focus and closes two new cycles without changing the saved queue', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    await startLocalEpisode(f);
    const saved = structuredClone(f.serverQueue);
    const entries = [...f.savedEntries];
    const held: Parameters<Parameters<typeof f.holdProgress>[0]>[0][] = [];
    f.holdProgress((request) => held.push(request));
    const closings: Promise<void>[] = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      if (cycle) {
        assertEquals(await peerCanClaim(f), true, 'pageHide released focus');
        const resume = f.target.command('play');
        await settled();
        f.clock.tick(150);
        await resume;
        assertEquals(f.playing, true);
        assertEquals(
          await peerCanClaim(f),
          false,
          'returned local playback holds focus again',
        );
      }
      f.samplePosition(28000 + cycle * 1000);
      let completed = false;
      const hiding = f.local.pageHide(false).then(() => completed = true);
      closings.push(hiding.then(() => {}));
      await settled();
      assertEquals(f.playing, false);
      assertEquals(f.progressWrites.length, cycle + 1);
      assertEquals(f.progressWrites[cycle], {
        body: { positionMs: 28000 + cycle * 1000 },
        keepalive: true,
      });
      assertEquals(
        completed,
        false,
        'each pageHide awaits its current final receipt',
      );
      assertEquals(f.serverQueue, saved);
      assertEquals(f.savedEntries, entries);
      assertEquals(
        f.writes,
        [],
        'standalone episode does not rewrite the saved song queue',
      );
    }
    for (let cycle = 0; cycle < 3; cycle++) {
      held[cycle].reply({
        progress: {
          positionMs: 28000 + cycle * 1000,
          isPlayed: false,
          changedAtMs: 2000 + cycle,
        },
      });
      await closings[cycle];
    }
    await f.local.pageHide(false);
    assertEquals(f.progressWrites.length, 3);
    f.samplePosition(30050);
    f.local.pageHidden();
    await f.local.pageHide(false);
    assertEquals(
      f.progressWrites.length,
      3,
      'idle stopped native drift is not a new fact',
    );
    assertEquals(f.serverQueue, saved);
  } finally {
    f.dispose();
  }
});

Deno.test('episode transitions never wait on storage; takeover and unknown end preserve final facts', async () => {
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    {},
  );
  try {
    await startLocalEpisode(f);
    const held: Parameters<Parameters<typeof f.holdProgress>[0]>[0][] = [];
    f.holdProgress((request) => held.push(request));
    f.samplePosition(8000);
    f.clock.tick(15000);
    f.samplePosition(9000);
    await f.local.playStation(station);
    assertEquals(f.target.state.player?.current?.kind, 'station');
    await startLocalEpisode(f, {
      ...podcastEpisode,
      id: 'unknown',
      durationMs: null,
    }, true);
    f.audioEvent('ended');
    assertEquals(f.target.state.player?.current?.kind, 'song');
    const hiding = f.local.pageHide();
    assertEquals(f.progressWrites.map((w) => w.body), [
      { positionMs: 8000 },
      { positionMs: 9000 },
      { isPlayed: true },
    ]);
    // Transitions are nonblocking; explicit pageHide now joins final receipts.
    for (const request of held) {
      request.reply({
        progress: { positionMs: 9000, isPlayed: false, changedAtMs: 5000 },
      });
    }
    await hiding;
  } finally {
    f.dispose();
  }
});

for (const direct of [true, false]) {
  for (const paused of [true, false]) {
    Deno.test(`progress records actual successful ${direct ? 'original' : 'transcode'} seek paused=${paused} and reset drops private facts`, async () => {
      const f = await localQueueFixture(
        undefined,
        undefined,
        undefined,
        undefined,
        {},
      );
      try {
        const head = f.holdHead();
        const play = f.local.playEpisode(podcastEpisode, show, undefined, true);
        await settled();
        f.clock.tick(150);
        (await head).reply(
          undefined,
          direct
            ? { 'Accept-Ranges': 'bytes' }
            : { 'X-Content-Duration': '90' },
        );
        await play;
        if (paused) await f.target.command('pause');
        await f.target.seek(12750);
        assertEquals(f.playing, !paused);
        assertEquals(
          f.target.state.player?.state,
          paused ? 'paused' : 'playing',
        );
        assertEquals(f.progressWrites.at(-1)?.body, {
          positionMs: direct ? 12750 : 12000,
        });
        const writes = f.progressWrites.length;
        f.local.reset();
        f.clock.tick(30000);
        assertEquals(f.progressWrites.length, writes);
      } finally {
        f.dispose();
      }
    });
  }
}

Deno.test('a browser autoplay refusal explains how to start the ready episode', () => {
  const error = new DOMException('Gesture required', 'NotAllowedError');
  const shown = episodePlaybackFailure(error) as Error;
  assertEquals(
    shown.message,
    'The episode is ready. Press Play to start it in this browser.',
  );
  assertEquals(shown.cause, error);
  const network = new Error('Network failed');
  assertEquals(episodePlaybackFailure(network), network);
});

Deno.test('a ready episode waits for an older startup to retire instead of losing Play', async () => {
  const f = await localQueueFixture();
  try {
    const song = f.target.command('play');
    f.clock.tick(150);
    await song;
    const head = f.holdHead();
    const first = f.local.playEpisode(podcastEpisode, show);
    const request = await head;
    const second = f.local.playEpisode(
      { ...podcastEpisode, id: 'newer' },
      show,
    );
    request.reply(undefined, { 'Accept-Ranges': 'bytes' });
    await Promise.all([first, second]);
    assertEquals(f.target.state.player?.current?.kind, 'episode');
    const current = f.target.state.player?.current;
    assertEquals(current?.kind === 'episode' && current.episode.id, 'newer');
  } finally {
    f.dispose();
  }
});

for (const cancel of ['pause', 'reset', 'signal'] as const) {
  Deno.test(`waiting standalone Play is withdrawn by ${cancel}`, async () => {
    const f = await localQueueFixture();
    try {
      const song = f.target.command('play');
      f.clock.tick(150);
      await song;
      const head = f.holdHead();
      const first = f.local.playEpisode(podcastEpisode, show);
      const request = await head;
      const controller = new AbortController();
      const second = f.local.playEpisode(
        { ...podcastEpisode, id: 'newer' },
        show,
        controller.signal,
      );
      if (cancel === 'pause') await f.target.command('pause');
      else if (cancel === 'reset') f.local.reset();
      else controller.abort();
      request.reply(undefined, { 'Accept-Ranges': 'bytes' });
      await Promise.all([first, second]);
      assertEquals(f.playing, false);
      const current = f.target.state.player?.current;
      assertEquals(
        current?.kind === 'episode' && current.episode.id === 'newer',
        false,
      );
    } finally {
      f.dispose();
    }
  });
}

for (const direct of [true, false]) {
  Deno.test(`local episode plays alone, seeks ${direct ? 'original' : 'transcoded'} audio, and returns the untouched queue`, async () => {
    const f = await localQueueFixture();
    try {
      const song = f.target.command('play');
      f.clock.tick(150);
      await song;
      f.samplePosition(4230);
      const head = f.holdHead();
      const play = f.local.playEpisode(podcastEpisode, show);
      (await head).reply(
        undefined,
        direct ? { 'Accept-Ranges': 'bytes' } : { 'X-Content-Duration': '90' },
      );
      await play;
      await f.savedIdle();
      assertEquals(f.savedPosition, 4230);
      assertEquals(f.target.state.player?.current?.kind, 'episode');
      assertEquals(f.target.state.player?.capabilities, {
        isLive: false,
        isSeekable: true,
      });
      assertEquals(f.target.queue.state.page?.items, []);
      assertEquals(f.target.state.hasQueueItems, false);
      const writes = f.writes.length;
      await f.target.seek(12750);
      if (direct) assertEquals(f.seeks.at(-1), 12750);
      else {assertEquals(
          new URL(f.audioUrl!).searchParams.get('startMs'),
          '12000',
        );}
      const saved = f.serverQueue;
      f.clock.tick(30000);
      await f.target.command('pause');
      assertEquals(f.serverQueue, saved);
      assertEquals(f.writes.length, writes);
      const resumeHead = f.holdHead();
      const resume = f.target.command('play');
      f.clock.tick(150);
      (await resumeHead).reply(undefined, { 'Accept-Ranges': 'bytes' });
      await resume;
      await f.target.command('next');
      await f.target.command('previous');
      assertEquals(f.target.state.player?.current?.kind, 'episode');
      f.audioEvent('ended');
      await settled();
      assertEquals(f.target.state.player?.current?.kind, 'song');
      assertEquals(f.target.state.player?.positionMs, 4230);
      assertEquals(f.target.queue.state.page?.items.length, 2);
      assertEquals(f.writes.length, writes);
      assertEquals(
        f.reports.every((row) => (row as { songId: string }).songId === 'a'),
        true,
      );
    } finally {
      f.dispose();
    }
  });
}

Deno.test('a queue saved by another device waits until the local episode has ended', async () => {
  const f = await localQueueFixture();
  try {
    const head = f.holdHead();
    const play = f.local.playEpisode(podcastEpisode, show);
    await settled();
    f.clock.tick(150);
    (await head).reply(undefined, { 'Accept-Ranges': 'bytes' });
    await play;
    f.publishQueue(['x', 'a'], 0, 7000, true);
    await f.savedIdle();
    f.clock.tick(15000);
    await f.savedIdle();
    assertEquals(f.target.state.player?.current?.kind, 'episode');
    assertEquals(f.playing, true);
    assertEquals(f.writes, []);
    f.audioEvent('ended');
    await settled();
    const current = f.target.state.player?.current;
    assertEquals(current?.kind === 'song' && current.song.id, 'x');
    assertEquals(f.target.state.player?.positionMs, 7000);
    assertEquals(f.writes, []);
  } finally {
    f.dispose();
  }
});

Deno.test('another device inserting and selecting a new song overrides local playback but preserves shared keys', async () => {
  const f = await localQueueFixture();
  try {
    const play = f.target.command('play');
    f.clock.tick(150);
    await play;
    const known = f.savedEntries;
    f.publishQueue(['x', 'a', 'b', 'c'], 0, 7000, true);
    await f.savedIdle();
    assertEquals(f.savedEntries.slice(1), known);
    assertEquals(f.currentIndex, 0);
    assertEquals(
      f.target.state.player?.current?.kind === 'song' &&
        f.target.state.player.current.song.id,
      'x',
    );
    assertEquals(f.playing, false);
    assertEquals(f.writes, []);
  } finally {
    f.dispose();
  }
});

for (const later of ['regular save', 'another device save'] as const) {
  Deno.test(`a failed visibility correction survives rereads until ${later}`, async () => {
    const f = await localQueueFixture();
    try {
      const play = f.target.command('play');
      f.clock.tick(150);
      await play;
      f.samplePosition(1234);
      f.writeOnce((request) =>
        request.reject(new Error('Correction PUT failed'))
      );
      f.publishQueue(['hidden', 'a', 'b', 'c'], 0, 7000);
      await f.savedIdle();
      assertEquals(f.writes.length, 1);
      await f.refreshSaved();
      await f.savedIdle();
      assertEquals(f.currentIndex, 1);
      assertEquals(f.savedEntries[f.currentIndex].songId, 'a');
      assertEquals(f.playing, true);
      assertEquals(f.writes.length, 1, 'rereads do not retry the correction');
      if (later === 'another device save') {
        f.publishQueue(['x', 'hidden', 'a', 'b', 'c'], 0, 5000, true);
        await f.savedIdle();
        assertEquals(f.currentIndex, 0);
        assertEquals(f.playing, false);
        f.clock.tick(15000);
        await f.savedIdle();
        assertEquals(f.writes.length, 1);
      } else {
        f.samplePosition(2345);
        f.clock.tick(15000);
        await f.savedIdle();
        assertEquals(f.writes.length, 2);
        assertEquals(f.serverQueue.currentIndex, 1);
        assertEquals(f.serverQueue.positionMs, 2345);
      }
    } finally {
      f.dispose();
    }
  });
}

Deno.test('visibility correction survives repeated regular-save failures without its own retry loop', async () => {
  const f = await localQueueFixture(undefined, undefined, () => {});
  try {
    const play = f.target.command('play');
    f.clock.tick(150);
    await play;
    f.writeOnce((request) => request.reject(new Error('Correction failed')));
    f.publishQueue(['hidden', 'a', 'b', 'c'], 0, 7000);
    await f.savedIdle();
    let attempts = 1;
    for (const position of [2000, 3000]) {
      f.samplePosition(position);
      f.writeOnce((request) =>
        request.reject(new Error('Regular save failed'))
      );
      f.clock.tick(15000);
      await f.savedIdle();
      assertEquals(f.writes.length, ++attempts);
      await f.refreshSaved();
      await f.savedIdle();
      assertEquals(f.currentIndex, 1);
      assertEquals(f.playing, true);
      assertEquals(f.writes.length, attempts);
    }
    f.samplePosition(4000);
    f.clock.tick(15000);
    await f.savedIdle();
    assertEquals(f.writes.length, attempts + 1);
    assertEquals(f.serverQueue.currentIndex, 1);
    assertEquals(f.serverQueue.positionMs, 4000);
  } finally {
    f.dispose();
  }
});

Deno.test('a visibility-only conflict leaves the pending correction eligible for the next regular save', async () => {
  const f = await localQueueFixture();
  try {
    const play = f.target.command('play');
    f.clock.tick(150);
    await play;
    f.samplePosition(1234);
    f.writeOnce((request) => {
      f.publishQueue(['hidden', 'a', 'b', 'c', 'returned'], 0, 7000);
      request.reject(new ApiError(409, { code: 'queue_conflict' }));
    });
    f.publishQueue(['hidden', 'a', 'b', 'c'], 0, 7000);
    await f.savedIdle();
    assertEquals(f.currentIndex, 1);
    assertEquals(f.playing, true);
    assertEquals(
      f.writes.length,
      1,
      'a conflict does not cause an immediate retry',
    );
    f.samplePosition(2345);
    f.clock.tick(15000);
    await f.savedIdle();
    assertEquals(f.writes.length, 2);
    assertEquals(f.serverQueue.currentIndex, 1);
    assertEquals(f.serverQueue.positionMs, 2345);
  } finally {
    f.dispose();
  }
});

Deno.test('a conflict which only the catalog caused does not stop position saves', async () => {
  const f = await localQueueFixture();
  try {
    const play = f.target.command('play');
    f.clock.tick(150);
    await play;
    f.writeOnce((request) => {
      f.publishQueue(['a', 'b', 'c', 'returned'], 0);
      request.reject(new ApiError(409, { code: 'queue_conflict' }));
    });
    f.samplePosition(1234);
    f.clock.tick(15000);
    await f.savedIdle();
    assertEquals(f.writes.length, 1);
    f.samplePosition(2345);
    f.clock.tick(15000);
    await f.savedIdle();
    assertEquals(f.writes.length, 2, 'the next regular save is sent');
    assertEquals(f.serverQueue.positionMs, 2345);
    assertEquals(f.playing, true);
  } finally {
    f.dispose();
  }
});

for (const change of ['before', 'behind', 'remove', 'duplicate'] as const) {
  Deno.test(`local playback survives a saved-queue visibility change ${change}`, async () => {
    const f = await localQueueFixture();
    try {
      if (change === 'duplicate') {
        f.publishQueue(['a', 'b', 'a', 'c'], 2);
        await f.savedIdle();
      }
      const playing = f.target.command('play');
      f.clock.tick(150);
      await playing;
      await f.target.queue.show('local');
      f.samplePosition(1234);
      const old = f.savedEntries;
      const active = old[f.currentIndex];
      const clears = f.clears;
      const ids = change === 'before'
        ? ['x', 'a', 'b', 'c']
        : change === 'behind'
        ? ['a', 'x', 'b', 'c']
        : change === 'remove'
        ? ['a', 'c']
        : ['x', 'a', 'b', 'a', 'c'];
      const current = change === 'before' ? 1 : change === 'duplicate' ? 3 : 0;
      f.publishQueue(ids, current);
      await f.savedIdle();
      assertEquals(f.savedEntries.map((entry) => entry.songId), ids);
      assertEquals(f.savedEntries[f.currentIndex], active);
      assertEquals(f.clears, clears);
      assertEquals(f.playing, true);
      assertEquals(f.target.position(f.clock.now()), 1234);
      f.samplePosition(2345);
      assertEquals(f.target.position(f.clock.now()), 2345);
      assertEquals(
        f.reports.some((body) =>
          (body as { state: string }).state === 'stopped'
        ),
        false,
      );
      assertEquals(
        f.target.queue.state.page?.items.map((item) =>
          item.reference.kind === 'song' && item.reference.id
        ),
        ids.slice(current + 1),
      );
    } finally {
      f.dispose();
    }
  });
}

for (const state of ['playing', 'starting', 'paused'] as const) {
  Deno.test(`a returned saved current respects local ${state} before the regular save`, async () => {
    const f = await localQueueFixture();
    try {
      const head = state === 'starting' ? f.holdHead() : undefined;
      const playing = f.target.command('play');
      f.clock.tick(150);
      const request = head ? await head : undefined;
      if (!head) await playing;
      f.samplePosition(state === 'starting' ? 0 : 1234);
      if (state === 'paused') await f.target.command('pause');
      if (state !== 'paused') assertEquals(f.writes, []);
      const clears = f.clears;
      const active = f.savedEntries[0];
      f.publishQueue(['hidden', 'a', 'b', 'c'], 0, 7000);
      await f.savedIdle();
      if (state === 'paused') {
        assertEquals(f.savedEntries[f.currentIndex].songId, 'hidden');
        assertEquals(f.target.position(f.clock.now()), 7000);
        assertEquals(f.serverQueue.currentIndex, 0);
      } else {
        assertEquals(f.savedEntries[f.currentIndex], active);
        assertEquals(f.clears, clears);
        assertEquals(f.serverQueue.songIds, ['hidden', 'a', 'b', 'c']);
        assertEquals(f.serverQueue.currentIndex, 1);
        assertEquals(f.serverQueue.positionMs, state === 'starting' ? 0 : 1234);
        assertEquals(f.writes, [{
          songIds: ['hidden', 'a', 'b', 'c'],
          currentIndex: 1,
          positionMs: state === 'starting' ? 0 : 1234,
          expectedVersion: 2,
        }]);
        request?.reply(undefined, { 'Accept-Ranges': 'bytes' });
        await playing;
        assertEquals(f.playing, true);
        f.samplePosition(2345);
        assertEquals(f.target.position(f.clock.now()), 2345);
      }
    } finally {
      f.dispose();
    }
  });
}

Deno.test('local playback still stops when its song leaves or another device selects a known entry', async () => {
  for (const removeCurrent of [false, true]) {
    const f = await localQueueFixture();
    try {
      const playing = f.target.command('play');
      f.clock.tick(150);
      await playing;
      f.publishQueue(
        removeCurrent ? ['b', 'c'] : ['x', 'a', 'b', 'c'],
        removeCurrent ? 0 : 2,
        0,
        !removeCurrent,
      );
      await f.savedIdle();
      assertEquals(f.playing, false);
      const current = f.target.state.player?.current;
      assertEquals(current?.kind === 'song' && current.song.id, 'b');
    } finally {
      f.dispose();
    }
  }
});

Deno.test('a conflicting local selection correction reads again without replaying the save', async () => {
  const f = await localQueueFixture();
  try {
    const playing = f.target.command('play');
    f.clock.tick(150);
    await playing;
    f.samplePosition(1234);
    let attempts = 0;
    f.writeOnce((request) => {
      attempts++;
      f.publishQueue(['hidden', 'a', 'b', 'c'], 2, 5000, true);
      request.reject(new ApiError(409, { code: 'queue_conflict' }));
    });
    f.publishQueue(['hidden', 'a', 'b', 'c'], 0, 7000);
    await f.savedIdle();
    assertEquals(attempts, 1);
    assertEquals(f.currentIndex, 2);
    assertEquals(f.playing, false);
  } finally {
    f.dispose();
  }
});

Deno.test('local song invalidation reloads current and visible rows without publishing stale facts', async () => {
  const old = Promise.withResolvers<Song>();
  const latest = Promise.withResolvers<Song>();
  let aReads = 0;
  let revision = 'old';
  const f = await localQueueFixture(undefined, undefined, undefined, (id) => {
    if (id === 'a') return ++aReads === 1 ? old.promise : latest.promise;
    return Promise.resolve({ ...song, id, label: `${revision} ${id}` });
  });
  try {
    await f.target.queue.show('local');
    await settled();
    assertEquals(
      f.target.queue.state.page?.items.map((item) =>
        item.kind === 'song' && item.song.label
      ),
      ['old b', 'old c'],
    );
    revision = 'new';
    f.local.invalidateSongs();
    latest.resolve({ ...song, id: 'a', label: 'new a' });
    await settled();
    old.resolve({ ...song, id: 'a', label: 'stale a' });
    await settled();
    const current = f.target.state.player?.current;
    assertEquals(current?.kind === 'song' && current.song.label, 'new a');
    assertEquals(
      f.target.queue.state.page?.items.map((item) =>
        item.kind === 'song' && item.song.label
      ),
      ['new b', 'new c'],
    );
    assertEquals(f.target.state.player?.state, 'stopped');
  } finally {
    f.dispose();
  }
});

Deno.test('local playback uses refreshed song duration after a held stream HEAD', async () => {
  let durationMs = 90000;
  const f = await localQueueFixture(
    undefined,
    undefined,
    undefined,
    (id) => Promise.resolve({ ...song, id, durationMs }),
  );
  try {
    await settled();
    const head = f.holdHead();
    const play = f.target.command('play');
    f.clock.tick(150);
    const request = await head;
    await settled();
    durationMs = 180000;
    f.local.invalidateSongs();
    await settled();
    assertEquals(f.target.state.player?.durationMs, 180000);
    request.reply(undefined, { 'Accept-Ranges': 'bytes' });
    await play;
    assertEquals(f.target.state.player?.state, 'playing');
    assertEquals(f.target.state.player?.durationMs, 180000);
  } finally {
    f.dispose();
  }
});

const station: RadioStation = {
  id: 'signal',
  name: 'Night Signal',
  streamUrl: 'https://radio.example/live',
  homePageUrl: null,
  createdAtMs: 0,
  updatedAtMs: 0,
  artwork: null,
};

for (const event of ['error', 'ended'] as const) {
  Deno.test(`local radio reports a retryable interruption on ${event} after playback starts`, async () => {
    const failures: { message: string; retry?: () => Promise<void> }[] = [];
    const opens: string[] = [];
    const f = await localQueueFixture(
      undefined,
      (id) => {
        opens.push(id);
        return Promise.resolve({
          url: station.streamUrl,
          contentType: 'audio/mpeg',
        });
      },
      (error, retry) =>
        failures.push({ message: (error as Error).message, retry }),
    );
    try {
      const { target, clock } = f;
      const play = f.local.playStation(station);
      clock.tick(150);
      await play;
      assertEquals(target.state.player?.state, 'playing');

      f.audioEvent(event);
      assertEquals(f.audioUrl, undefined);
      assertEquals(target.state.player?.state, 'stopped');
      assertEquals(failures.map(({ message }) => message), [
        'The radio stream stopped.',
      ]);
      const retry = failures[0].retry;
      assertExists(retry);
      const resumed = retry();
      clock.tick(150);
      await resumed;
      assertEquals(opens, [station.id, station.id]);
      assertEquals(f.audioUrl, station.streamUrl);
      assertEquals(target.state.player?.state, 'playing');

      f.audioEvent(event);
      const staleRetry = failures[1].retry;
      assertExists(staleRetry);
      const other = f.local.playStation({ ...station, id: 'other' });
      clock.tick(150);
      await other;
      await staleRetry();
      assertEquals(opens, [station.id, station.id, 'other']);
    } finally {
      f.dispose();
    }
  });
}

Deno.test('local radio keeps the saved song, closes on pause, reopens on play and never reports the station', async () => {
  let opens = 0;
  const url = 'http://melofon.home/music/api/v1/radio-stations/signal/stream';
  const f = await localQueueFixture(undefined, (id) => {
    assertEquals(id, station.id);
    opens++;
    return Promise.resolve({ url, contentType: 'audio/mpeg' });
  });
  const { local, target, clock } = f;
  try {
    const songPlay = target.command('play');
    clock.tick(150);
    await songPlay;
    f.samplePosition(4230);
    await local.playStation(station);
    assertEquals(target.state.player?.current?.kind, 'station');
    assertEquals(target.state.player?.capabilities, {
      isLive: true,
      isSeekable: false,
    });
    assertEquals(f.audioUrl, url);
    assertEquals(f.savedPosition, 4230);
    await target.seek(7500);
    await target.command('next');
    assertEquals(f.savedPosition, 4230);
    assertEquals(f.currentIndex, 0);
    assertEquals(f.audioUrl, url);

    await target.command('pause');
    assertEquals(f.audioUrl, undefined);
    assertEquals(target.state.player?.state, 'paused');
    const resume = target.command('play');
    clock.tick(150);
    await resume;
    assertEquals(opens, 2);
    assertEquals(f.audioUrl, url);
    assertEquals(target.state.player?.state, 'playing');
    clock.tick(30_000);
    await local.pageHide();
    assertEquals(f.audioUrl, undefined);
    assertEquals(
      f.reports.map((body) =>
        (body as { songId: string; state: string }).state
      ),
      [
        'starting',
        'playing',
        'stopped',
      ],
    );
    assertEquals(f.reports.map((body) => (body as { songId: string }).songId), [
      'a',
      'a',
      'a',
    ]);
    assertEquals(f.savedPosition, 4230);
    assertEquals(
      await target.captureQueueSongs()!(new AbortController().signal),
      ['a', 'b', 'c'],
    );
  } finally {
    f.dispose();
  }
});

Deno.test('local radio aborts a pending probe on pause and does not load a late or unsupported source', async () => {
  const probe = Promise.withResolvers<{ url: string; contentType: string }>();
  const started = Promise.withResolvers<AbortSignal>();
  const f = await localQueueFixture(undefined, (_, signal) => {
    started.resolve(signal);
    return probe.promise;
  });
  try {
    const play = f.local.playStation(station);
    f.clock.tick(150);
    const signal = await started.promise;
    await assertRejects(
      () =>
        f.target.captureQueueTarget()!([{ kind: 'song', id: 'a' }], {
          clear: true,
          startPlaying: true,
        }),
      Error,
      'Wait for the station',
    );
    assertEquals(
      await f.target.captureQueueSongs()!(new AbortController().signal),
      ['a', 'b', 'c'],
    );
    await f.target.command('pause');
    assertEquals(signal.aborted, true);
    probe.resolve({ url: station.streamUrl, contentType: 'audio/unsupported' });
    await play;
    assertEquals(f.audioUrl, undefined);
    assertEquals(f.target.state.player?.state, 'paused');
    const resume = f.target.command('play');
    f.clock.tick(150);
    await assertRejects(
      () => resume,
      Error,
      "This station can't play in the browser.",
    );
    assertEquals(f.audioUrl, undefined);
    assertEquals(f.reports, []);
  } finally {
    f.dispose();
  }
});

Deno.test('pausing radio cannot cancel the outgoing song position save', async () => {
  const f = await localQueueFixture();
  try {
    const songPlay = f.target.command('play');
    f.clock.tick(150);
    await songPlay;
    const olderSave = f.holdWrite();
    f.samplePosition(3000);
    f.clock.tick(15_000);
    const { apply } = await olderSave;
    f.samplePosition(4700);
    await f.local.playStation(station);
    await f.target.command('pause');
    assertEquals(f.audioUrl, undefined);
    apply();
    await f.savedIdle();
    // Join the handoff's idle continuation and the write it starts.
    await settled();
    await f.savedIdle();
    assertEquals(f.savedPosition, 4700);
  } finally {
    f.dispose();
  }
});

for (const first of ['station', 'episode'] as const) {
  Deno.test(`switching standalone sources after ${first} preserves the outgoing song save`, async () => {
    const f = await localQueueFixture();
    try {
      const playing = f.target.command('play');
      f.clock.tick(150);
      await playing;
      const olderSave = f.holdWrite();
      f.samplePosition(3000);
      f.clock.tick(15000);
      const { apply } = await olderSave;
      f.samplePosition(4700);
      if (first === 'station') await f.local.playStation(station);
      else await f.local.playEpisode(podcastEpisode, show);
      if (first === 'station') await f.local.playEpisode(podcastEpisode, show);
      else await f.local.playStation(station);
      apply();
      await f.savedIdle();
      await settled();
      await f.savedIdle();
      assertEquals(f.savedPosition, 4700);
    } finally {
      f.dispose();
    }
  });
}

async function shuffleThroughQueue(
  fixture: Awaited<ReturnType<typeof localQueueFixture>>,
) {
  const { target, clock } = fixture;
  await target.setShuffle(true);
  const starting = target.command('play');
  clock.tick(150);
  await starting;
  await target.command('next');
  await target.command('next');
  assertEquals(fixture.currentIndex, 2);
  assertEquals(fixture.playing, true);
}

for (const mode of ['failure', 'conflict', 'superseded'] as const) {
  Deno.test(`shuffle Previous follows the queue result after a ${mode} write`, async () => {
    const fixture = await localQueueFixture();
    const { target } = fixture;
    try {
      await shuffleThroughQueue(fixture);
      const writing = fixture.holdWrite();
      const previous = target.command('previous');
      const { request, apply } = await writing;
      if (mode === 'superseded') {
        const pause = target.command('pause');
        apply();
        await previous;
        await pause;
        assertEquals(fixture.currentIndex, 1);
        assertEquals(fixture.playing, false);
      } else if (mode === 'conflict') {
        request.reject(new ApiError(409, { code: 'queue_conflict' }));
        await previous;
        assertEquals(fixture.currentIndex, 2);
      } else {
        request.reject(new Error('Save failed'));
        await assertRejects(() => previous, Error, 'Save failed');
        assertEquals(fixture.currentIndex, 2);
      }

      if (mode !== 'superseded') {
        await target.command('previous');
        assertEquals(fixture.currentIndex, 1);
        assertEquals(fixture.playing, true);
      }
      await target.command('previous');
      assertEquals(fixture.currentIndex, 0);
      assertEquals(fixture.playing, true);
    } finally {
      fixture.dispose();
    }
  });
}

Deno.test('shuffle only starts a new visited cycle when its wrap is saved', async () => {
  const fixture = await localQueueFixture();
  const { target } = fixture;
  try {
    await shuffleThroughQueue(fixture);
    await target.setRepeat('all');
    fixture.writeOnce((request) => request.reject(new Error('Save failed')));
    await assertRejects(() => target.command('next'), Error, 'Save failed');
    await target.setRepeat('off');
    await target.command('next');
    assertEquals(fixture.currentIndex, 2);

    await target.setRepeat('all');
    await target.command('next');
    assertEquals(fixture.currentIndex, 0);
    await target.setRepeat('off');
    await target.command('next');
    assertEquals(fixture.currentIndex, 1);
  } finally {
    fixture.dispose();
  }
});

async function peerCanClaim(
  fixture: Awaited<ReturnType<typeof localQueueFixture>>,
) {
  const peer = createPlaybackLeadership(
    fixture.channel(),
    'z',
    fixture.clock,
    () => {},
  );
  try {
    const claiming = peer.acquire();
    await settled();
    fixture.clock.tick(150);
    return await claiming;
  } finally {
    peer.close();
  }
}

const references = [{ kind: 'song', id: 'a' }] as const;

for (
  const mode of [
    'empty',
    'reference error',
    'canceled',
    'conflict',
    'write error',
  ] as const
) {
  Deno.test(`local enqueue releases its idle playback claim after ${mode}`, async () => {
    const reading = Promise.withResolvers<AbortSignal>();
    const ids = Promise.withResolvers<string[]>();
    const abort = new AbortController();
    const fixture = await localQueueFixture(async (_, signal) => {
      reading.resolve(signal);
      return await ids.promise;
    });
    try {
      const enqueue = fixture.target.captureQueueTarget()!;
      const action = enqueue(references, { startPlaying: true }, abort.signal);
      await settled();
      fixture.clock.tick(150);
      const signal = await reading.promise;
      assertEquals(await peerCanClaim(fixture), false);
      if (mode === 'empty') ids.resolve([]);
      else if (mode === 'reference error') ids.reject(new Error('Read failed'));
      else {
        if (mode === 'canceled') {
          abort.abort();
          assertEquals(signal.aborted, true);
        } else {
          fixture.writeOnce((request) =>
            request.reject(
              mode === 'conflict'
                ? new ApiError(409, { code: 'queue_conflict' })
                : new Error('Write failed'),
            )
          );
        }
        ids.resolve(['a']);
      }
      await assertRejects(
        () => action,
        Error,
        {
          empty: 'No songs',
          'reference error': 'Read failed',
          canceled: 'aborted',
          conflict: 'changed elsewhere',
          'write error': 'Write failed',
        }[mode],
      );
      assertEquals(fixture.playing, false);
      assertEquals(await peerCanClaim(fixture), true);
    } finally {
      fixture.dispose();
    }
  });
}

Deno.test('failed local enqueue leaves established playback in control', async () => {
  const fixture = await localQueueFixture(() => Promise.resolve([]));
  try {
    const start = fixture.target.command('play');
    fixture.clock.tick(150);
    await start;
    const enqueue = fixture.target.captureQueueTarget()!;
    await assertRejects(
      () => enqueue(references, { startPlaying: true }),
      Error,
      'No songs',
    );
    assertEquals(fixture.playing, true);
    assertEquals(await peerCanClaim(fixture), false);
  } finally {
    fixture.dispose();
  }
});

Deno.test('failed local enqueue cannot revoke its newer in-flight successor claim', async () => {
  const reads = [0, 1].map(() => ({
    started: Promise.withResolvers<void>(),
    ids: Promise.withResolvers<string[]>(),
  }));
  let called = 0;
  const fixture = await localQueueFixture(() => {
    const { started, ids } = reads[called++];
    started.resolve();
    return ids.promise;
  });
  try {
    const enqueue = fixture.target.captureQueueTarget()!;
    const old = enqueue(references, { startPlaying: true });
    await settled();
    fixture.clock.tick(150);
    await reads[0].started.promise;
    const successor = enqueue(references, { startPlaying: true });
    await reads[1].started.promise;
    reads[0].ids.reject(new Error('Read failed'));
    await assertRejects(() => old, Error, 'Read failed');
    assertEquals(await peerCanClaim(fixture), false);
    reads[1].ids.resolve(['a']);
    await successor;
    assertEquals(fixture.playing, true);
    assertEquals(await peerCanClaim(fixture), false);
  } finally {
    fixture.dispose();
  }
});

Deno.test('failed idle navigation also releases its playback claim', async () => {
  const fixture = await localQueueFixture();
  try {
    fixture.writeOnce((request) => request.reject(new Error('Write failed')));
    const next = fixture.target.command('next');
    await settled();
    fixture.clock.tick(150);
    await assertRejects(() => next, Error, 'Write failed');
    assertEquals(await peerCanClaim(fixture), true);
  } finally {
    fixture.dispose();
  }
});

Deno.test('replay gain honors mode and clips boosts against peak', () => {
  assertEquals(replayGain(song, 'off'), 1);
  assertEquals(replayGain(song, 'track'), 1.25);
  assertEquals(replayGain(song, 'album'), 10 ** (-6 / 20));
});

for (const direct of [true, false]) {
  Deno.test(`local ${direct ? 'direct' : 'transcode'} playback restores and seeks the saved occurrence`, async () => {
    const fixture = playbackFixture();
    const clock = playbackClock();
    const saved = createSavedQueue(fixture);
    let version = 1;
    let sample = 0;
    let url = '';
    let playing = false;
    let deferPosition: ((complete: () => void) => void) | undefined;
    let finishRead: (() => void) | undefined;
    let holdRead = false;
    let ended: (() => void) | undefined;
    const saves: { position: number; keepalive: boolean }[] = [];
    const api = {
      ...fixture.api,
      get generation() {
        return fixture.api.generation;
      },
      request<T>(
        path: string,
        options?: Parameters<typeof fixture.api.request>[1],
      ) {
        const pending = fixture.api.request<T>(path, options);
        const request = fixture.take(path, options?.method ?? 'GET');
        if (path === '/me/queue') {
          const body = request.options.body as {
            songIds: string[];
            currentIndex: number;
            positionMs: number;
          } | undefined;
          if (body) {
            saves.push({
              position: body.positionMs,
              keepalive: !!options?.keepalive,
            });
          }
          const complete = () =>
            request.reply({
              version: body ? ++version : version,
              queue: body ??
                { songIds: ['a', 'a'], currentIndex: 1, positionMs: 3456 },
            });
          if (!body && holdRead) finishRead = complete;
          else if (body && deferPosition) deferPosition(complete);
          else complete();
        } else if (options?.method === 'HEAD') {
          request.reply(undefined, {
            'Accept-Ranges': direct ? 'bytes' : 'none',
            'X-Content-Duration': '89',
          });
        } else request.reply({ accepted: true });
        return pending;
      },
    };
    saved.dispose();
    const queue = createSavedQueue({ ...fixture, api });
    const local = createLocalPlayer({
      api,
      clock,
      saved: queue,
      progress: createEpisodeProgress({
        api,
        clock,
        events: fixture.events,
        enabled: () => false,
        active: () => true,
        clockOffsetMs: () => 0,
        read: () => Promise.reject(new Error('Unexpected progress read')),
        revalidate: () =>
          Promise.reject(new Error('Unexpected progress revalidation')),
      }),
      reporter: createPlaybackReporter(api, clock),
      channel: playbackChannels(),
      tabId: 'a',
      radioStream: () =>
        Promise.reject(new Error('Unexpected station request')),
      supportsAudio: () => true,
      capabilitiesReady: () => Promise.resolve(),
      readSong: () => Promise.resolve(song),
      resolveReferences: () => Promise.resolve(['a']),
      gainMode: () => 'off',
      random: () => 0,
      reportError(error) {
        throw error;
      },
      audio: {
        position: () => sample,
        load(href, at) {
          url = href;
          sample = at;
        },
        seek(at) {
          sample = at;
        },
        play() {
          playing = true;
          return Promise.resolve();
        },
        pause() {
          playing = false;
        },
        clear() {
          playing = false;
          sample = 0;
        },
        volume() {},
        gain() {},
        prepareGain() {},
        listen(receive) {
          ended = () => receive('ended');
          return () => {};
        },
      },
    });
    local.start('user');
    await queue.start();
    assertEquals(local.target.position(clock.now()), 3456);
    const [first, second] = queue.state.entries;
    const localQueue = local.target.queue;
    holdRead = true;
    const refreshing = localQueue.refresh();
    holdRead = false;
    try {
      // They wait for the read. The second is for a list which the first
      // one changes: its position would be an old one.
      const edits = [
        localQueue.move(first.id, 1),
        localQueue.move(first.id, 0),
        localQueue.move('gone', 1),
      ];
      const { writing, loading } = localQueue.state;
      assertEquals([writing, loading], [true, false], 'nothing looks new');
      assertEquals(localQueue.beginDrag(first.id), true);
      for (let i = 0; i < 6; i++) await settled();
      assertEquals(saves.length, 0);
      finishRead!();
      await refreshing;
      assertEquals(await Promise.all(edits), ['applied', undefined, undefined]);
      assertEquals(await localQueue.move(first.id, 0), 'applied');
      assertEquals(localQueue.state.dragging, first.id, 'the drag goes on');
      localQueue.cancelDrag();
      assertEquals(queue.state.entries, [first, second]);
      assertEquals(saves.splice(0).length, 2);
    } finally {
      finishRead!();
    }
    const claiming = local.target.command('play');
    await local.target.command('pause');
    clock.tick(150);
    await claiming;
    assertEquals(playing, false);
    const start = local.target.command('play');
    clock.tick(150);
    await start;
    assertEquals(playing, true);
    assertEquals(new URL(url).pathname, '/music/api/v1/songs/a/stream');
    assertEquals(
      new URL(url).searchParams.get('startMs'),
      direct ? null : '3000',
    );
    await local.target.seek(7567);
    assertEquals(
      new URL(url).searchParams.get('startMs'),
      direct ? null : '7000',
    );
    assertEquals(local.target.position(clock.now()), direct ? 7567 : 7000);
    const put = Promise.withResolvers<() => void>();
    deferPosition = put.resolve;
    clock.tick(14_999);
    assertEquals(saves.length, 0);
    clock.tick(1);
    assertEquals(saves.at(-1)?.position, direct ? 7567 : 7000);
    const complete = await put.promise;
    deferPosition = undefined;
    sample += 1000;
    const paused = local.target.command('pause');
    assertEquals(playing, false);
    complete();
    await paused;
    assertEquals(queue.state.positionMs, direct ? 8567 : 8000);

    await local.target.setRepeat('single');
    await local.target.command('play');
    function finishTrack() {
      return new Promise<void>((resolve) => {
        const unsubscribe = local.subscribe(({ busy }) => {
          if (!busy) {
            unsubscribe();
            resolve();
          }
        });
        ended!();
      });
    }
    // The catalog can include padding beyond the source duration used to
    // decide whether a transcode is empty. End must still load playable audio.
    await local.target.seek(song.durationMs!);
    assertEquals(
      new URL(url).searchParams.get('startMs'),
      direct ? null : '88000',
    );
    assertEquals(local.target.position(clock.now()), direct ? 89_999 : 88_000);
    await finishTrack();
    assertEquals(playing, true);
    assertEquals(queue.state.currentIndex, 1);
    assertEquals(local.target.position(clock.now()), 0);
    await local.target.setShuffle(true);
    await local.target.setRepeat('off');
    await finishTrack();
    assertEquals(queue.state.currentIndex, 0);
    assertEquals(playing, true);

    const enqueue = local.target.captureQueueTarget()!;
    const secondPut = Promise.withResolvers<() => void>();
    deferPosition = secondPut.resolve;
    clock.tick(15_000);
    deferPosition = undefined;
    sample += 2000;
    const hide = local.pageHide();
    assertEquals(playing, false);
    (await secondPut.promise)();
    await hide;
    assertEquals(saves.at(-1), { position: 2000, keepalive: true });
    api.advanceGeneration();
    local.reset();
    await assertRejects(() => enqueue([{ kind: 'song', id: 'a' }], {}));
    queue.dispose();
  });
}
