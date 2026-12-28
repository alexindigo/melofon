import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  type CommandSource,
  createPlayer,
  type PlayerStateSnapshot,
} from '../src/player.ts';
import { createPlayback, naturallyCompletesEpisode } from '../src/playback.ts';
import { createPodcastProgress } from '../src/podcast-progress.ts';
import type { QueueMedia } from '../src/queue-source.ts';
import type { NowPlaying } from '../src/nowplaying.ts';
import type { SongRow } from '../src/library.ts';
import { authFixture } from './helpers/authentication.ts';
import { createNotify } from '../src/notify.ts';
import { createMedia } from '../src/media.ts';
import { createPlaybackSource } from '../src/playback-source.ts';
import { pcmOrigin } from '../src/pcm-origin.ts';
import { wave } from './helpers/concurrent-playback.ts';

const alice: CommandSource = { kind: 'http', userId: 'alice', user: 'alice' };
const bob: CommandSource = { kind: 'http', userId: 'bob', user: 'bob' };

Deno.test('naturallyCompletesEpisode: only matching natural episode ancestry forces zero', () => {
  const episode = (id: string): QueueMedia => ({
    reference: { kind: 'episode', id },
    facts: {
      kind: 'episode',
      channelId: 'show',
      title: id,
      artistName: null,
      durationMs: null,
    },
  });
  assert(
    naturallyCompletesEpisode('a', 'natural', [
      null,
      episode('b'),
      episode('a'),
    ]),
  );
  assertEquals(
    naturallyCompletesEpisode('a', 'natural', [episode('b')]),
    false,
  );
  assertEquals(naturallyCompletesEpisode('a', 'natural', []), false);
  assertEquals(
    naturallyCompletesEpisode('a', 'failure', [episode('a')]),
    false,
  );
});

async function fixture(
  targets?: {
    preparePlayback(signal: AbortSignal): Promise<void>;
    hasPlaybackTarget(): boolean;
  },
  preparation: Partial<
    Pick<
      Parameters<typeof createPlayback>[0],
      'resolveQueueReference' | 'prepareQueueMedia'
    >
  > = {},
) {
  const f = await authFixture();
  const channel = await f.store.podcasts.add('https://podcast.test/engine');
  await f.store.podcasts.saveFeed(channel.id, {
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
  const episodes = await f.store.podcasts.episodes(channel.id);
  const other = await f.auth.users.create(f.admin.id, {
    username: 'bob',
    password: 'password-bob',
    role: 'user',
  });
  const progress = createPodcastProgress(f.store, createNotify());
  const a = { ...alice, userId: f.admin.id };
  const b = { ...bob, userId: other.id };
  const media: QueueMedia[] = episodes.map((episode) => ({
    reference: { kind: 'episode', id: episode.id },
    facts: {
      kind: 'episode',
      channelId: channel.id,
      title: episode.title,
      artistName: 'Show',
      durationMs: 3600000,
    },
  }));
  let time = 0;
  const player = createPlayer({ now: () => time, monotonicNow: () => time });
  let saved: PlayerStateSnapshot | undefined;
  const playback = createPlayback({
    player,
    cfg: {},
    nowPlaying: {} as NowPlaying,
    library: { getSong: () => Promise.resolve(null) },
    podcastProgress: progress,
    targets,
    ...preparation,
    persistence: {
      saveState(snapshot) {
        saved = structuredClone(snapshot);
      },
      saveQueue(_queue, snapshot) {
        saved = structuredClone(snapshot);
      },
    },
  });
  return {
    ...f,
    progress,
    playback,
    player,
    media,
    a,
    b,
    saved: () => saved!,
    advance(ms: number) {
      time += ms;
    },
    async close() {
      await playback.close();
      await progress.close();
      await f.close();
    },
  };
}

for (const refinementMs of [0, 1, 2, 50]) {
  for (const newerAt of ['none', 'pending', 'settled'] as const) {
    for (const exit of ['stop', 'close', 'next', 'remove'] as const) {
      Deno.test(`speaker pause refinement: +${refinementMs}ms, newer=${newerAt}, ${exit} after exact ACK cannot recapture`, async () => {
        const f = await fixture();
        const release = Promise.withResolvers<void>();
        const estimateMs = refinementMs === 0 ? 6000 : 6050;
        const exactMs = estimateMs + refinementMs;
        // Round up to a real 44.1kHz frame whose integer projection is exactMs.
        const exactFrames = (BigInt(exactMs - 6000) * 44100n + 999n) /
          1000n;
        const writes: Parameters<typeof f.store.podcastProgress.set>[] = [];
        let cutoffs = 0;
        const detach = f.playback.attachSink({
          cutoff(mapping, intent, commit) {
            assertEquals(intent, 'pause');
            cutoffs++;
            return release.promise.then(() =>
              commit({
                ...mapping,
                nextEpoch: mapping.epoch + 1n,
                admittedNs: 99n,
                progress: {
                  ...mapping,
                  sourceFrames: exactFrames,
                  capturedNs: 99n,
                  status: 'scheduled',
                  error: 'none',
                },
              })
            );
          },
        });
        const id = f.media[0].reference.kind === 'episode'
          ? f.media[0].reference.id
          : '';
        let newer: ReturnType<typeof f.progress.patch> | undefined;
        try {
          await f.progress.patch(f.a.userId!, id, { positionMs: 6000 });
          const initial = await f.progress.get(f.a.userId!, id);
          const entries = await f.playback.queueAddSources(
            f.media,
            { play: true },
            f.a,
          );
          const source = f.playback.openSource(
            entries[0].id,
            f.player.status().generation,
          )!;
          assertEquals(source.startMs, 6000);
          const mapping = f.playback.bindSource(source, 1n, 1n)!;
          assert(mapping);
          assert(f.playback.sourceAccepted(source, 44100n));
          const estimate = {
            ...mapping,
            sourceFrames: BigInt(estimateMs - 6000) * 44100n / 1000n,
            capturedNs: 1n,
            status: 'scheduled' as const,
            error: 'none',
          };
          assert(f.playback.sourceProgress(source, estimate));
          assertEquals(f.player.status().itemProgressMs, estimateMs);
          const set = f.store.podcastProgress.set;
          f.store.podcastProgress.set = (...args) => {
            writes.push(structuredClone(args));
            return set(...args);
          };
          f.playback.pause(f.a);
          assertEquals(f.player.status().state, 'pause');
          assertEquals(f.player.status().itemProgressMs, estimateMs);
          assert(source.signal.aborted, 'Pause retires reader authority');
          assertEquals(f.playback.sourceProgress(source, estimate), false);
          if (newerAt === 'pending') {
            newer = f.progress.patch(f.a.userId!, id, { positionMs: 62000 });
          }
          assertEquals(
            writes,
            [],
            'cutoff has not yet supplied an exact place',
          );
          release.resolve();
          await f.progress.drain();
          assertEquals(f.player.status().itemProgressMs, exactMs);
          assertEquals(f.player.status().state, 'pause');
          const paused = await f.progress.get(f.a.userId!, id);
          if (newerAt === 'settled') {
            newer = f.progress.patch(f.a.userId!, id, { positionMs: 62000 });
          }
          const expected = newer ? await newer : paused;
          assert(expected);
          assertEquals(expected.positionMs, newer ? 62000 : exactMs);
          assertEquals(expected.isPlayed, false);
          if (refinementMs === 0 && newerAt === 'none') {
            assertEquals(
              expected,
              initial,
              'unchanged place has no timestamp write',
            );
          }
          const expectedPositions = [
            ...(refinementMs === 0 ? [] : [exactMs]),
            ...(newer ? [62000] : []),
          ];
          assertEquals(
            writes.map(([userId, episodeId, row]) => ({
              userId,
              episodeId,
              positionMs: row.positionMs,
              isPlayed: row.isPlayed,
            })),
            expectedPositions.map((positionMs) => ({
              userId: f.a.userId!,
              episodeId: id,
              positionMs,
              isPlayed: false,
            })),
          );
          const beforeExit = structuredClone(writes);
          if (exit === 'stop') f.playback.stop(f.b);
          else if (exit === 'close') await f.playback.close();
          else if (exit === 'next') await f.playback.next(f.b);
          else await f.playback.queueRemove(entries[0].id, undefined, f.b);
          if (exit === 'next' || exit === 'remove') {
            assertEquals(f.player.status().current?.id, entries[1].id);
            assertEquals(f.player.status().itemProgressMs, 0);
          }
          assertEquals(
            f.playback.sourceProgress(source, {
              ...estimate,
              sourceFrames: 44100n,
              capturedNs: 100n,
            }),
            false,
            'retired native callbacks cannot publish into the current occurrence',
          );
          await f.playback.close();
          await f.progress.drain();
          assertEquals(await f.progress.get(f.a.userId!, id), expected);
          assertEquals(
            writes,
            beforeExit,
            'exit and shutdown admit no second save',
          );
          assertEquals(
            cutoffs,
            1,
            'exit does not request another native cutoff',
          );
        } finally {
          release.resolve();
          await newer;
          detach();
          await f.close();
        }
      });
    }
  }
}

for (const sourceFrames of [0n, 44100n]) {
  Deno.test(`podcast movement guard: delayed native ${sourceFrames} receipt keeps acceptance order and duplicate stop/close is inert`, async () => {
    const f = await fixture();
    const release = Promise.withResolvers<void>();
    const writes: number[] = [];
    const detach = f.playback.attachSink({
      cutoff(mapping, _intent, commit) {
        return release.promise.then(() =>
          commit({
            ...mapping,
            nextEpoch: 2n,
            admittedNs: 99n,
            progress: {
              ...mapping,
              sourceFrames,
              capturedNs: 99n,
              status: 'scheduled',
              error: 'none',
            },
          })
        );
      },
    });
    const id = f.media[0].reference.kind === 'episode'
      ? f.media[0].reference.id
      : '';
    let newer: Promise<unknown> | undefined, closed: Promise<void> | undefined;
    try {
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      const [entry] = await f.playback.queueAddSources(
        [f.media[0]],
        { play: true },
        f.a,
      );
      const source = f.playback.openSource(
        entry.id,
        f.player.status().generation,
      )!;
      assert(f.playback.bindSource(source, 1n, 1n));
      const set = f.store.podcastProgress.set;
      f.store.podcastProgress.set = (...args) => {
        writes.push(args[2].positionMs);
        return set(...args);
      };
      f.playback.pause(f.a);
      newer = f.progress.patch(f.a.userId!, id, { positionMs: 2400000 });
      f.playback.stop(f.b);
      closed = f.playback.close();
      release.resolve();
      const expected = await newer;
      await closed;
      await f.progress.drain();
      assertEquals(await f.progress.get(f.a.userId!, id), expected);
      assertEquals(writes, sourceFrames === 0n ? [2400000] : [601000, 2400000]);
    } finally {
      release.resolve();
      await newer;
      await closed;
      detach();
      await f.close();
    }
  });
}

Deno.test('podcast movement guard: periodic no-movement capture preserves whole newer row', async () => {
  const f = await fixture();
  await f.playback.close();
  const interval = globalThis.setInterval;
  let tick!: () => void;
  globalThis.setInterval = ((handler: () => void) => {
    tick = handler;
    return interval(() => {}, 2147483647);
  }) as typeof setInterval;
  const playback = (() => {
    try {
      return createPlayback({
        player: f.player,
        cfg: {},
        library: { getSong: () => Promise.resolve(null) },
        nowPlaying: {} as NowPlaying,
        podcastProgress: f.progress,
      });
    } finally {
      globalThis.setInterval = interval;
    }
  })();
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    await playback.queueAddSources([f.media[0]], { play: true }, f.a);
    await f.progress.patch(f.a.userId!, id, { positionMs: 2400000 });
    const expected = await f.progress.get(f.a.userId!, id);
    for (let i = 0; i < 15; i++) tick();
    await f.progress.drain();
    assertEquals(await f.progress.get(f.a.userId!, id), expected);
  } finally {
    await playback.close();
    await f.close();
  }
});

for (const durationMs of [3600000, null]) {
  Deno.test(`podcast movement guard: natural end forces played without numeric movement (${durationMs})`, async () => {
    const f = await fixture();
    const media = {
      ...f.media[0],
      facts: { ...f.media[0].facts, durationMs },
    } as QueueMedia;
    const id = media.reference.kind === 'episode' ? media.reference.id : '';
    const positionMs = durationMs === null ? 0 : 600000;
    try {
      await f.progress.patch(f.a.userId!, id, { positionMs });
      const [entry] = await f.playback.queueAddSources(
        [media],
        { play: true },
        f.a,
      );
      const source = f.playback.openSource(
        entry.id,
        f.player.status().generation,
      )!;
      assert(f.playback.reportSourceOutcome(source, 'eof'));
      await f.playback.advanceEnded();
      await f.progress.drain();
      const row = await f.progress.get(f.a.userId!, id);
      assertEquals(row?.positionMs, positionMs);
      assertEquals(row?.isPlayed, true);
    } finally {
      await f.close();
    }
  });
}

for (const selection of ['next', 'replacement'] as const) {
  for (const nativeCutoff of [false, true]) {
    for (const positionMs of [3539999, 3540000]) {
      Deno.test(`podcast playback: duplicate ${selection} qualifies outgoing resume ${positionMs} (native cutoff=${nativeCutoff})`, async () => {
        const f = await fixture();
        const release = Promise.withResolvers<void>();
        const detach = nativeCutoff
          ? f.playback.attachSink({
            cutoff(mapping, _intent, commit) {
              return release.promise.then(() =>
                commit({
                  ...mapping,
                  nextEpoch: 2n,
                  admittedNs: 99n,
                  progress: {
                    ...mapping,
                    sourceFrames: 44100n,
                    capturedNs: 99n,
                    status: 'scheduled',
                    error: 'none',
                  },
                })
              );
            },
          })
          : () => {};
        const id = f.media[0].reference.kind === 'episode'
          ? f.media[0].reference.id
          : '';
        try {
          const entries = await f.playback.queueAddSources(
            [f.media[0], f.media[0]],
            { play: true },
            f.a,
          );
          // Explicit seek supplies the outgoing position even at the played edge.
          await f.playback.seek({
            positionMs: positionMs - (nativeCutoff ? 1000 : 0),
          }, f.a);
          if (nativeCutoff) {
            const source = f.playback.openSource(
              entries[0].id,
              f.player.status().generation,
            )!;
            assert(f.playback.bindSource(source, 1n, 1n));
            f.playback.pause(f.b);
          }
          const selecting = selection === 'next'
            ? f.playback.next(f.a)
            : f.playback.queueAddSources(
              [f.media[0]],
              { clear: true, play: true },
              f.a,
            );
          release.resolve();
          await selecting;
          const played = positionMs === 3540000;
          const view = f.player.status();
          assert(view.current?.id !== entries[0].id);
          await f.progress.drain();
          const row = await f.progress.get(f.a.userId!, id);
          assertEquals(row?.positionMs, positionMs);
          assertEquals(row?.isPlayed, played);
          assertEquals(
            f.playback.openSource(view.current!.id, view.generation)?.startMs,
            played ? 0 : positionMs,
          );
          assertEquals(f.saved().ownerUserId, f.a.userId);
        } finally {
          release.resolve();
          detach();
          await f.close();
        }
      });
    }
  }
}

for (const intent of ['pause', 'stop'] as const) {
  Deno.test(`podcast playback: ${intent} current removal resolves new place without preparing targets`, async () => {
    let preparations = 0;
    const f = await fixture({
      hasPlaybackTarget: () => true,
      preparePlayback() {
        preparations++;
        return Promise.resolve();
      },
    });
    const id = f.media[1].reference.kind === 'episode'
      ? f.media[1].reference.id
      : '';
    try {
      await f.progress.patch(f.b.userId!, id, { positionMs: 1500000 });
      const entries = await f.playback.queueAddSources(
        f.media,
        { play: true },
        f.a,
      );
      f.playback[intent](f.a);
      const before = preparations;
      await f.playback.queueRemove(entries[0].id, undefined, f.b);
      assertEquals(preparations, before);
      assertEquals(f.player.status().state, 'pause');
      assertEquals(f.player.status().current?.id, entries[1].id);
      assertEquals(f.player.status().itemProgressMs, 1500000);
      assertEquals(f.saved().ownerUserId, f.b.userId);
      await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
      await f.playback.play(f.a);
      assertEquals(preparations, before + 1);
      assertEquals(
        f.playback.openSource(entries[1].id, f.player.status().generation)
          ?.startMs,
        1500000,
      );
    } finally {
      await f.close();
    }
  });
}

Deno.test('podcast playback: same occurrence pause/Play/restart/seek bypass personal lookup', async () => {
  const f = await fixture();
  try {
    await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
    f.progress.resumePosition = () => {
      throw new Error('same occurrence must not look up personal progress');
    };
    await f.playback.seek({ positionMs: 700000 }, f.b);
    f.playback.pause(f.b);
    await f.playback.play(f.b);
    assertEquals(f.player.status().itemProgressMs, 700000);
    f.playback.stop(f.b);
    await f.playback.play(f.b);
    assertEquals(f.player.status().itemProgressMs, 700000);
    await f.playback.restart(f.b);
    assertEquals(f.player.status().itemProgressMs, 0);
    assertEquals(f.saved().ownerUserId, f.a.userId);
  } finally {
    await f.close();
  }
});

Deno.test('podcast playback: Bob Play/seek/pause keeps Alice 600000 ownership, not Bob 1500000', async () => {
  const f = await fixture();
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    await f.progress.patch(f.b.userId!, id, { positionMs: 1500000 });
    await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
    assertEquals(f.player.status().itemProgressMs, 600000);
    f.playback.pause(f.a);
    await f.progress.drain();
    await f.progress.patch(f.a.userId!, id, { positionMs: 900000 });
    await f.playback.play(f.b);
    assertEquals(f.player.status().itemProgressMs, 600000);
    assertEquals(f.playback.serverNowPlayingView()?.commander?.id, f.b.userId);
    await f.playback.seek({ positionMs: 700000 }, f.b);
    f.playback.pause(f.b);
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 700000);
    assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 1500000);
    assertEquals(f.saved().ownerUserId, f.a.userId);
    await f.progress.patch(f.a.userId!, id, { positionMs: 0 });
    assertEquals(f.player.status().itemProgressMs, 700000);
    await f.playback.play(f.b);
    assertEquals(
      f.player.openSource(1, f.player.status().generation)?.startMs,
      700000,
    );
    await f.playback.seek({ positionMs: 0 }, f.b);
    assertEquals(f.player.status().itemProgressMs, 0);
  } finally {
    await f.close();
  }
});

Deno.test('podcast playback: selectors switch owners, restart retains owner, restore ignores personal row', async () => {
  const f = await fixture();
  const ids = f.media.map((m) =>
    m.reference.kind === 'episode' ? m.reference.id : ''
  );
  try {
    await f.progress.patch(f.a.userId!, ids[0], { positionMs: 600000 });
    await f.progress.patch(f.b.userId!, ids[1], { positionMs: 1500000 });
    await f.playback.queueAddSources(f.media, { play: true }, f.a);
    f.advance(1000);
    await f.playback.next(f.b);
    assertEquals(f.player.status().itemProgressMs, 1500000);
    assertEquals(f.saved().ownerUserId, f.b.userId);
    await f.progress.drain();
    assertEquals(
      (await f.progress.get(f.a.userId!, ids[0]))?.positionMs,
      601000,
    );
    await f.playback.restart(f.a);
    assertEquals(f.player.status().itemProgressMs, 0);
    assertEquals(f.saved().ownerUserId, f.b.userId);
    await f.playback.seek({ positionMs: 123456 }, f.a);
    f.playback.pause(f.a);
    const snapshot = {
      ...f.saved(),
      queue: f.player.queue().items,
      version: f.player.queue().version,
    };
    await f.progress.patch(f.b.userId!, ids[1], { isPlayed: true });
    await f.playback.restore(snapshot);
    await f.playback.play(f.a);
    assertEquals(f.player.status().itemProgressMs, 123456);
    assertEquals(f.saved().ownerUserId, f.b.userId);
    assert(!JSON.stringify(f.playback.queueView()).includes('ownerUserId'));
  } finally {
    await f.close();
  }
});

Deno.test('podcast playback: unknown-duration source resume and explicit seek retain offsets', async () => {
  const f = await fixture();
  const media = {
    ...f.media[0],
    facts: { ...f.media[0].facts, durationMs: null },
  } as QueueMedia;
  const id = media.reference.kind === 'episode' ? media.reference.id : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    const [entry] = await f.playback.queueAddSources(
      [media],
      { play: true },
      f.a,
    );
    assertEquals(
      f.playback.openSource(entry.id, f.player.status().generation)?.startMs,
      600000,
    );
    await f.playback.seek({ positionMs: 700000 }, f.b);
    assertEquals(
      f.playback.openSource(entry.id, f.player.status().generation)?.startMs,
      700000,
    );
  } finally {
    await f.close();
  }
});

Deno.test('podcast playback: natural readers inherit owner, honor offsets and reset naturally completed duplicates', async () => {
  const f = await fixture();
  const ids = f.media.map((m) =>
    m.reference.kind === 'episode' ? m.reference.id : ''
  );
  try {
    await f.progress.patch(f.a.userId!, ids[0], { positionMs: 600000 });
    await f.progress.patch(f.a.userId!, ids[1], { positionMs: 300000 });
    const entries = await f.playback.queueAddSources(
      [f.media[0], f.media[1], f.media[0]],
      { play: true },
      f.a,
    );
    const first = f.playback.openSource(
      entries[0].id,
      f.player.status().generation,
    )!;
    const next = await f.playback.prepareNextSource(first);
    assert(next.status === 'read');
    assertEquals(next.read.source.startMs, 300000);
    assert(f.playback.admitSource(next.read));
    const duplicate = await f.playback.prepareNextSource(next.read.source);
    assert(duplicate.status === 'read');
    assertEquals(duplicate.read.source.startMs, 0);
    assert(f.playback.admitSource(duplicate.read));
    assert(f.playback.reportSourceOutcome(first, 'eof'));
    await f.playback.advanceEnded();
    assertEquals(f.player.status().current?.id, entries[1].id);
    assertEquals(f.player.status().itemProgressMs, 300000);
    assertEquals(f.saved().ownerUserId, f.a.userId);
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, ids[0]))?.isPlayed, true);
    assert(f.playback.reportSourceOutcome(next.read.source, 'eof'));
    await f.playback.advanceEnded();
    assertEquals(f.player.status().current?.id, entries[2].id);
    assertEquals(f.player.status().itemProgressMs, 0);
  } finally {
    await f.close();
  }
});

Deno.test('podcast playback: known Play adopts unowned without moving, invalidates speculative owner context', async () => {
  const f = await fixture();
  const id = f.media[1].reference.kind === 'episode'
    ? f.media[1].reference.id
    : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    const entries = await f.playback.queueAddSources(f.media, { play: true });
    f.advance(1234);
    const source = f.playback.openSource(
      entries[0].id,
      f.player.status().generation,
    )!;
    const prior = await f.playback.prepareNextSource(source);
    assert(prior.status === 'read');
    assertEquals(prior.read.source.startMs, 0);
    const state = f.playback.preparationState(source);
    await f.playback.play(f.a);
    assertEquals(f.player.status().itemProgressMs, 1234);
    assertEquals(f.saved().ownerUserId, f.a.userId);
    assert(prior.read.source.signal.aborted);
    assertEquals(f.playback.admitSource(prior.read), false);
    assert(f.playback.preparationState(source).context !== state.context);
    const next = await f.playback.prepareNextSource(source);
    assert(next.status === 'read');
    assertEquals(next.read.source.startMs, 600000);
  } finally {
    await f.close();
  }
});

for (const writer of ['patch', 'other player'] as const) {
  for (const admitted of [false, true]) {
    Deno.test(`podcast dependency: ${writer} invalidates future (admitted=${admitted}) before storage`, async () => {
      const f = await fixture();
      const other = createPlayback({
        player: createPlayer({ now: () => 0, monotonicNow: () => 0 }),
        cfg: {},
        library: { getSong: () => Promise.resolve(null) },
        nowPlaying: {} as NowPlaying,
        podcastProgress: f.progress,
      });
      const release = Promise.withResolvers<void>();
      let fences = 0;
      const detach = f.playback.attachSink({
        cutoff: () => null,
        reanchor(mapping, commit) {
          fences++;
          commit({
            ...mapping,
            nextEpoch: 2n,
            admittedNs: 99n,
            progress: {
              ...mapping,
              sourceFrames: 44100n,
              capturedNs: 99n,
              status: 'scheduled',
              error: 'none',
            },
          });
          return Promise.resolve();
        },
      });
      const ids = f.media.map((m) =>
        m.reference.kind === 'episode' ? m.reference.id : ''
      );
      let write: Promise<unknown> | undefined;
      try {
        await f.progress.patch(f.a.userId!, ids[0], { positionMs: 600000 });
        await f.progress.patch(f.a.userId!, ids[1], { positionMs: 300000 });
        const [entry] = await f.playback.queueAddSources(
          f.media,
          { play: true },
          f.a,
        );
        if (writer === 'other player') {
          await other.queueAddSources([f.media[1]], { play: true }, f.a);
          await other.seek({ positionMs: 900000 }, f.b);
          await f.progress.drain();
        }
        const current = f.playback.openSource(
          entry.id,
          f.player.status().generation,
        )!;
        assert(f.playback.bindSource(current, 1n, 1n));
        const future = await f.playback.prepareNextSource(current);
        assert(future.status === 'read');
        assertEquals(future.read.source.startMs, 300000);
        if (admitted) {
          assert(f.playback.admitSource(future.read));
          assert(f.playback.bindSource(future.read.source, 1n, 1n));
          assert(f.playback.sourceAccepted(future.read.source, 44100n));
        }
        const state = f.playback.preparationState(current);
        const revision = f.playback.queueView().version;
        await f.progress.patch(f.b.userId!, ids[1], { positionMs: 1200000 });
        await f.progress.patch(f.a.userId!, ids[0], { positionMs: 700000 });
        assertEquals(
          f.playback.preparationState(current).context,
          state.context,
        );
        assertEquals(fences, 0);
        assert(!future.read.source.signal.aborted);
        const set = f.store.podcastProgress.set;
        f.store.podcastProgress.set = async (...args) => {
          await release.promise;
          return await set(...args);
        };
        if (writer === 'patch') {
          write = f.progress.patch(f.a.userId!, ids[1], { positionMs: 900000 });
        } else other.pause(f.b);
        assert(
          future.read.source.signal.aborted,
          'accepted fact fences stale input synchronously',
        );
        assert(f.playback.preparationState(current).context !== state.context);
        assertEquals(fences, admitted ? 1 : 0);
        assertEquals(f.player.status().current?.id, entry.id);
        assertEquals(
          f.player.status().itemProgressMs,
          admitted ? 601000 : 600000,
        );
        assertEquals(f.saved().ownerUserId, f.a.userId);
        assertEquals(f.playback.queueView().version, revision);
        const resumed = admitted
          ? f.playback.openSource(entry.id, f.player.status().generation)!
          : current;
        const replacement = await f.playback.prepareNextSource(resumed);
        assert(replacement.status === 'read');
        assertEquals(replacement.read.source.startMs, 900000);
        assertEquals(
          (await f.progress.get(f.b.userId!, ids[1]))?.positionMs,
          1200000,
        );
      } finally {
        release.resolve();
        await write;
        detach();
        await other.close();
        await f.close();
      }
    });
  }
}

Deno.test('podcast dependency: in-flight resume is invalidated before its lookup settles', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const id = f.media[1].reference.kind === 'episode'
    ? f.media[1].reference.id
    : '';
  const resume = f.progress.resumePosition;
  let preparing: ReturnType<typeof f.playback.prepareNextSource> | undefined;
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 300000 });
    const [entry] = await f.playback.queueAddSources(
      f.media,
      { play: true },
      f.a,
    );
    const source = f.playback.openSource(
      entry.id,
      f.player.status().generation,
    )!;
    f.progress.resumePosition = async (...args) => {
      const stale = await resume(...args);
      entered.resolve();
      await release.promise;
      return stale;
    };
    const context = f.playback.preparationState(source).context;
    preparing = f.playback.prepareNextSource(source);
    const rejected = assertRejects(
      () => Promise.resolve(preparing),
      Error,
      'cancelled',
    );
    void rejected.catch(() => {});
    await entered.promise;
    await f.progress.patch(f.a.userId!, id, { positionMs: 900000 });
    assert(f.playback.preparationState(source).context !== context);
    release.resolve();
    await rejected;
    f.progress.resumePosition = resume;
    const next = await f.playback.prepareNextSource(source);
    assert(next.status === 'read');
    assertEquals(next.read.source.startMs, 900000);
  } finally {
    release.resolve();
    await Promise.resolve(preparing).catch(() => {});
    await f.close();
  }
});

Deno.test('podcast dependency: forced-zero ancestry stays independent after its predecessor is no longer current', async () => {
  const f = await fixture();
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  try {
    const [entry] = await f.playback.queueAddSources(
      [f.media[0], f.media[1], f.media[0]],
      { play: true },
      f.a,
    );
    const current = f.playback.openSource(
      entry.id,
      f.player.status().generation,
    )!;
    const next = await f.playback.prepareNextSource(current);
    assert(next.status === 'read');
    assert(f.playback.admitSource(next.read));
    const duplicate = await f.playback.prepareNextSource(next.read.source);
    assert(duplicate.status === 'read');
    assertEquals(duplicate.read.source.startMs, 0);
    assert(f.playback.admitSource(duplicate.read));
    const context = f.playback.preparationState(current).context;
    // A periodic capture while A is current must not cancel its natural duplicate.
    f.progress.capture({
      userId: f.a.userId,
      episodeId: id,
      positionMs: 123,
      durationMs: null,
    });
    assert(!duplicate.read.source.signal.aborted);
    assert(f.playback.reportSourceOutcome(current, 'eof'));
    await f.playback.advanceEnded();
    // The final A capture occurs after B is promoted, with no A in current ancestry.
    await f.progress.patch(f.a.userId!, id, { positionMs: 900000 });
    assertEquals(
      f.playback.preparationState(next.read.source).context,
      context,
    );
    assert(!duplicate.read.source.signal.aborted);
    assert(f.playback.reportSourceOutcome(next.read.source, 'eof'));
    await f.playback.advanceEnded();
    assertEquals(f.player.status().itemProgressMs, 0);
  } finally {
    await f.close();
  }
});

Deno.test('podcast dependency: playback disposes its sole subscription before final close capture', async () => {
  const f = await fixture();
  await f.playback.close();
  const port = f.progress as typeof f.progress & {
    subscribe(
      listener: (
        identity: Readonly<{ userId: string; episodeId: string }>,
      ) => void,
    ): () => void;
  };
  const subscribe = port.subscribe?.bind(port);
  const capture = f.progress.capture;
  let subscriptions = 0, listeners = 0;
  const capturedWith: number[] = [];
  port.subscribe = function trackSubscription(listener) {
    subscriptions++;
    listeners++;
    const dispose = subscribe!(listener);
    return () => {
      listeners--;
      dispose();
    };
  };
  f.progress.capture = function observeCloseCapture(facts) {
    capturedWith.push(listeners);
    capture(facts);
  };
  const playback = createPlayback({
    player: createPlayer(),
    cfg: {},
    library: { getSong: () => Promise.resolve(null) },
    nowPlaying: {} as NowPlaying,
    podcastProgress: f.progress,
  });
  try {
    await playback.queueAddSources(f.media, { play: true }, f.a);
    assertEquals(subscriptions, 1);
    await playback.seek({ positionMs: 0 }, f.a);
    await playback.close();
    await playback.close();
    assertEquals(listeners, 0);
    assertEquals(capturedWith, [0]);
  } finally {
    await playback.close();
    await f.close();
  }
});

Deno.test('podcast playback: slow save never holds skip, current removal, replacement, clear or shutdown intent', async () => {
  const f = await fixture();
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const set = f.store.podcastProgress.set;
  f.store.podcastProgress.set = async (...args) => {
    entered.resolve();
    await release.promise;
    return await set(...args);
  };
  try {
    const entries = await f.playback.queueAddSources(
      f.media,
      { play: true },
      f.a,
    );
    f.advance(1234);
    await f.playback.next(f.b);
    await entered.promise;
    assertEquals(f.player.status().current?.id, entries[1].id);
    await f.playback.queueRemove(entries[1].id, undefined, f.a);
    await f.playback.queueAddSources(
      [f.media[0]],
      { clear: true, play: true },
      f.a,
    );
    assertEquals(
      f.player.status().itemProgressMs,
      1234,
      'pending capture is usable before write commits',
    );
    f.advance(1000);
    f.playback.queueClear(f.b);
    assertEquals(f.player.status().state, 'stop');
    await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
    assertEquals(f.player.status().itemProgressMs, 2234);
    f.advance(1000);
    await f.playback.close();
    assertEquals(
      f.player.status().state,
      'play',
      'shutdown capture must not replace play intent with pause',
    );
    release.resolve();
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 3234);
  } finally {
    release.resolve();
    await f.close();
  }
});

Deno.test('podcast playback: periodic playing captures, stop and unknown owner saves', async () => {
  const f = await fixture();
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  // Observe the owned scheduler, then drive its actual callback without waiting.
  await f.playback.close();
  const interval = globalThis.setInterval;
  let tick!: () => void;
  globalThis.setInterval = ((handler: () => void, ms: number) => {
    assertEquals(ms, 1000);
    tick = handler;
    return interval(() => {}, 2147483647);
  }) as typeof setInterval;
  const playback = (() => {
    try {
      return createPlayback({
        player: f.player,
        cfg: {},
        library: { getSong: () => Promise.resolve(null) },
        nowPlaying: {} as NowPlaying,
        podcastProgress: f.progress,
      });
    } finally {
      globalThis.setInterval = interval;
    }
  })();
  try {
    await playback.queueAddSources([f.media[0]], { play: true });
    f.advance(15000);
    for (let i = 0; i < 15; i++) tick();
    await f.progress.drain();
    assertEquals(await f.progress.get(f.a.userId!, id), null);
    await playback.play(f.a);
    f.advance(15000);
    for (let i = 0; i < 15; i++) tick();
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 30000);
    f.advance(1000);
    playback.stop(f.b);
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 31000);
    f.advance(15000);
    for (let i = 0; i < 15; i++) tick();
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 31000);
  } finally {
    await playback.close();
    await f.close();
  }
});

Deno.test('podcast playback: unknown-length decoder EOF is not the audible natural end', async () => {
  const f = await fixture();
  const detach = f.playback.attachSink();
  const item = {
    ...f.media[0],
    facts: { ...f.media[0].facts, durationMs: null },
  } as QueueMedia;
  const id = item.reference.kind === 'episode' ? item.reference.id : '';
  try {
    const [entry] = await f.playback.queueAddSources(
      [item],
      { play: true },
      f.a,
    );
    const source = f.playback.openSource(
      entry.id,
      f.player.status().generation,
    )!;
    const mapping = f.playback.bindSource(source, 1n, 1n)!;
    assert(f.playback.sourceAccepted(source, 44100n));
    assert(f.playback.sourceProgress(source, {
      ...mapping,
      sourceFrames: 44100n,
      capturedNs: 1n,
      status: 'scheduled',
      error: 'none',
    }));
    assert(f.playback.reportSourceOutcome(source, 'eof'));
    assert(f.playback.sealSource(source, 44100n));
    await f.playback.advanceEnded();
    await f.progress.drain();
    assertEquals(await f.progress.get(f.a.userId!, id), null);
    assertEquals(f.player.status().state, 'play');
    const completed = f.playback.completeSource(source, {
      ...mapping,
      target: 44100n,
      revision: 1n,
      status: 'complete',
    });
    await f.playback.advanceEnded();
    assert(await completed);
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.isPlayed, true);
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 1000);
  } finally {
    detach();
    await f.close();
  }
});

Deno.test('podcast playback: held native cutoff keeps immutable Alice facts while Bob starts independently', async () => {
  const f = await fixture();
  const release = Promise.withResolvers<void>();
  const detach = f.playback.attachSink({
    cutoff(mapping, _intent, commit) {
      return release.promise.then(() =>
        commit({
          ...mapping,
          nextEpoch: 2n,
          admittedNs: 99n,
          progress: {
            ...mapping,
            sourceFrames: 44100n,
            capturedNs: 99n,
            status: 'scheduled',
            error: 'none',
          },
        })
      );
    },
  });
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    await f.progress.patch(f.b.userId!, id, { positionMs: 1500000 });
    const [entry] = await f.playback.queueAddSources([f.media[0]], {
      play: true,
    }, f.a);
    const source = f.playback.openSource(
      entry.id,
      f.player.status().generation,
    )!;
    assert(f.playback.bindSource(source, 1n, 1n));
    f.playback.pause(f.b);
    f.playback.queueClear(f.b);
    await f.playback.queueAddSources([f.media[0]], { play: true }, f.b);
    assertEquals(f.player.status().itemProgressMs, 1500000);
    assertEquals(f.saved().ownerUserId, f.b.userId);
    release.resolve();
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 601000);
    assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 1500000);
  } finally {
    release.resolve();
    detach();
    await f.close();
  }
});

Deno.test('podcast playback: adoption reanchors already accepted future input without queue revision tricks', async () => {
  const f = await fixture();
  let fences = 0;
  const detach = f.playback.attachSink({
    cutoff: () => null,
    reanchor(mapping, commit) {
      fences++;
      commit({
        ...mapping,
        nextEpoch: 2n,
        admittedNs: 99n,
        progress: {
          ...mapping,
          sourceFrames: 44100n,
          capturedNs: 99n,
          status: 'scheduled',
          error: 'none',
        },
      });
      return Promise.resolve();
    },
  });
  const id = f.media[1].reference.kind === 'episode'
    ? f.media[1].reference.id
    : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    const [entry] = await f.playback.queueAddSources(f.media, { play: true });
    const source = f.playback.openSource(
      entry.id,
      f.player.status().generation,
    )!;
    assert(f.playback.bindSource(source, 1n, 1n));
    const next = await f.playback.prepareNextSource(source);
    assert(next.status === 'read');
    assert(f.playback.admitSource(next.read));
    assert(f.playback.bindSource(next.read.source, 1n, 1n));
    assert(f.playback.sourceAccepted(next.read.source, 44100n));
    const revision = f.playback.queueView().version;
    await f.playback.play(f.a);
    assertEquals(fences, 1);
    assertEquals(f.player.status().itemProgressMs, 1000);
    assertEquals(f.playback.queueView().version, revision);
    assert(next.read.source.signal.aborted);
    const resumed = f.playback.openSource(
      entry.id,
      f.player.status().generation,
    )!;
    assertEquals(resumed.startMs, 1000);
    const replacement = await f.playback.prepareNextSource(resumed);
    assert(replacement.status === 'read');
    assertEquals(replacement.read.source.startMs, 600000);
  } finally {
    detach();
    await f.close();
  }
});

Deno.test("podcast playback: a chosen queue entry starts at the chooser's place, choosing it again starts over", async () => {
  const f = await fixture();
  const id = f.media[1].reference.kind === 'episode'
    ? f.media[1].reference.id
    : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    await f.progress.patch(f.b.userId!, id, { positionMs: 1500000 });
    const entries = await f.playback.queueAddSources(
      f.media,
      { play: true },
      f.a,
    );
    await f.playback.playEntry(entries[1].id, f.b);
    assertEquals(f.player.status().current?.id, entries[1].id);
    assertEquals(f.player.status().itemProgressMs, 1500000);
    assertEquals(f.saved().ownerUserId, f.b.userId);
    f.playback.pause(f.b);
    await f.playback.playEntry(entries[1].id, f.b);
    assertEquals(f.player.status().itemProgressMs, 0);
    assertEquals(f.saved().ownerUserId, f.b.userId, 'the same entry');
    await f.playback.close();
    await f.progress.drain();
    assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 0);
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 600000);
  } finally {
    await f.close();
  }
});

type ExplicitChoice = 'entry' | 'addition';
function firstEpisode(f: Awaited<ReturnType<typeof fixture>>) {
  const reference = f.media[0].reference;
  assert(reference.kind === 'episode');
  return reference.id;
}
function chooseCurrent(
  f: Awaited<ReturnType<typeof fixture>>,
  path: ExplicitChoice,
  source?: CommandSource,
) {
  return path === 'entry'
    ? f.playback.playEntry(f.player.status().current!.id, source)
    : f.playback.queueAddSources([], {
      play: true,
      playbackFromPosition: 0,
    }, source);
}

async function sameEntryNext(
  f: Awaited<ReturnType<typeof fixture>>,
  method: 'melofon' | 'random' = 'melofon',
) {
  f.player.configureShuffle({ method, reshuffleOnAdd: false });
  await f.playback.setShuffle(true, f.a);
  await f.playback.setRepeat('all', f.a);
  assertEquals(
    f.player.queue().items[f.player.traversalIndex('next')]?.id,
    f.player.status().current?.id,
  );
}

for (const method of ['melofon', 'random'] as const) {
  for (const moved of [false, true]) {
    for (const row of ['place', 'none', 'played'] as const) {
      Deno.test(`podcast same-entry Next: ${method} Bob ${row}, Alice moved=${moved}`, async () => {
        const f = await fixture();
        const id = firstEpisode(f);
        try {
          await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
          if (row !== 'none') {
            await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
            if (row === 'played') {
              await f.progress.patch(f.b.userId!, id, { isPlayed: true });
            }
          }
          const bobBefore = await f.progress.get(f.b.userId!, id);
          const [entry] = await f.playback.queueAddSources(
            [f.media[0]],
            { play: true },
            f.a,
          );
          await sameEntryNext(f, method);
          if (moved) f.advance(1234);
          else {
            f.playback.pause(f.a);
            await f.progress.drain();
          }
          await f.progress.patch(f.a.userId!, id, { positionMs: 2400000 });
          const aliceBefore = await f.progress.get(f.a.userId!, id);
          const before = f.player.status();
          await f.playback.next(f.b);
          const view = f.player.status();
          assertEquals(view.current?.id, entry.id);
          assert(view.generation !== before.generation);
          const startMs = row === 'place' ? 900000 : 0;
          assertEquals(
            f.playback.openSource(entry.id, view.generation)?.startMs,
            startMs,
          );
          assertEquals(f.saved().ownerUserId, f.b.userId);
          await f.progress.drain();
          const aliceAfter = await f.progress.get(f.a.userId!, id);
          if (moved) assertEquals(aliceAfter?.positionMs, 601234);
          else assertEquals(aliceAfter, aliceBefore);
          assertEquals(await f.progress.get(f.b.userId!, id), bobBefore);
          await f.progress.patch(f.b.userId!, id, { positionMs: 1800000 });
          const newerBob = await f.progress.get(f.b.userId!, id);
          f.playback.pause(f.a);
          await f.progress.drain();
          assertEquals(await f.progress.get(f.b.userId!, id), newerBob);
          await f.playback.play(f.a);
          f.advance(1000);
          f.playback.pause(f.a);
          await f.progress.drain();
          assertEquals(
            (await f.progress.get(f.b.userId!, id))?.positionMs,
            startMs + 1000,
          );
          assertEquals(await f.progress.get(f.a.userId!, id), aliceAfter);
        } finally {
          await f.close();
        }
      });
    }
  }
}

for (const failure of [false, true]) {
  Deno.test(`podcast same-entry Next: ${failure ? 'failed' : 'held'} real capture preserves outgoing facts and does not hold Bob`, async () => {
    const f = await fixture();
    const id = firstEpisode(f);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const set = f.store.podcastProgress.set;
    try {
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
      await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
      await sameEntryNext(f);
      f.advance(1234);
      const before = f.player.status();
      f.store.podcastProgress.set = async (...args) => {
        if (args[0] === f.a.userId) {
          assertEquals(args[2].positionMs, 601234);
          entered.resolve();
          await release.promise;
          if (failure) throw new Error('outgoing save failed');
        }
        return await set(...args);
      };
      await f.playback.next(f.b);
      const view = f.player.status();
      assert(view.generation !== before.generation);
      assertEquals(
        f.playback.openSource(view.current!.id, view.generation)?.startMs,
        900000,
      );
      assertEquals(f.saved().ownerUserId, f.b.userId);
      await entered.promise;
      release.resolve();
      await f.progress.drain();
      assertEquals(
        (await f.progress.get(f.a.userId!, id))?.positionMs,
        failure ? 600000 : 601234,
      );
      assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 900000);
      f.advance(1000);
      f.playback.pause(f.a);
      await f.progress.drain();
      assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 901000);
    } finally {
      release.resolve();
      f.store.podcastProgress.set = set;
      await f.close();
    }
  });
}

for (const chooser of ['owner', 'unknown', 'provenance-only'] as const) {
  Deno.test(`podcast same-entry Next: ${chooser} retains owner and existing restart`, async () => {
    const f = await fixture();
    const id = firstEpisode(f);
    try {
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      const [entry] = await f.playback.queueAddSources(
        [f.media[0]],
        { play: true },
        f.a,
      );
      await sameEntryNext(f);
      f.progress.resumePosition = () => {
        throw new Error('owner/anonymous Next must bypass personal lookup');
      };
      await f.playback.next(
        chooser === 'owner'
          ? f.a
          : chooser === 'provenance-only'
          ? { kind: 'http', user: 'bob', via: 'owntone' }
          : undefined,
      );
      assertEquals(f.saved().ownerUserId, f.a.userId);
      assertEquals(
        f.playback.openSource(entry.id, f.player.status().generation)?.startMs,
        0,
      );
    } finally {
      await f.close();
    }
  });
}

for (const barrier of ['resume', 'targets'] as const) {
  Deno.test(`podcast same-entry Next: held ${barrier} cancelled without speculative capture`, async () => {
    let hold = false;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture({
      hasPlaybackTarget: () => true,
      async preparePlayback() {
        if (hold && barrier === 'targets') {
          entered.resolve();
          await release.promise;
        }
      },
    });
    const resume = f.progress.resumePosition;
    f.progress.resumePosition = async (...args) => {
      if (hold && barrier === 'resume') {
        entered.resolve();
        await release.promise;
      }
      return await resume(...args);
    };
    let selecting: Promise<unknown> | undefined;
    try {
      const id = firstEpisode(f);
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
      await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
      await sameEntryNext(f);
      f.advance(1234);
      const before = f.player.status();
      hold = true;
      selecting = Promise.resolve(f.playback.next(f.b));
      await Promise.race([
        entered.promise,
        selecting.then(() => {
          throw new Error('Bob Next bypassed personal preparation');
        }),
      ]);
      const rejected = assertRejects(() => selecting!, Error, 'cancelled');
      void rejected.catch(() => {});
      hold = false;
      await f.playback.seek({ positionMs: 700000 }, f.a);
      release.resolve();
      await rejected;
      await f.progress.drain();
      assertEquals(f.saved().ownerUserId, f.a.userId);
      assert(f.player.status().generation !== before.generation);
      assertEquals(f.player.status().itemProgressMs, 700000);
      assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 600000);
      assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 900000);
    } finally {
      release.resolve();
      await selecting?.catch(() => {});
      await f.close();
    }
  });
}

Deno.test('podcast same-entry Next: failed personal read leaves source and owner intact', async () => {
  const f = await fixture();
  try {
    const id = firstEpisode(f);
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
    await sameEntryNext(f);
    f.advance(1234);
    const before = f.player.status();
    const source = f.playback.openSource(
      before.current!.id,
      before.generation,
    )!;
    f.progress.resumePosition = () => Promise.reject(new Error('read failed'));
    await assertRejects(
      () => Promise.resolve(f.playback.next(f.b)),
      Error,
      'read failed',
    );
    assertEquals(f.saved().ownerUserId, f.a.userId);
    assertEquals(f.player.status().generation, before.generation);
    assert(!source.signal.aborted);
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 600000);
    assertEquals(await f.progress.get(f.b.userId!, id), null);
  } finally {
    await f.close();
  }
});

Deno.test('podcast same-entry Next: pending native cutoff retains Alice snapshot across restart', async () => {
  const f = await fixture();
  const release = Promise.withResolvers<void>();
  const detach = f.playback.attachSink({
    cutoff(mapping, _intent, commit) {
      return release.promise.then(() =>
        commit({
          ...mapping,
          nextEpoch: 2n,
          admittedNs: 99n,
          progress: {
            ...mapping,
            sourceFrames: 44100n,
            capturedNs: 99n,
            status: 'scheduled',
            error: 'none',
          },
        })
      );
    },
  });
  let selecting: Promise<unknown> | undefined;
  try {
    const id = firstEpisode(f);
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
    const [entry] = await f.playback.queueAddSources(
      [f.media[0]],
      { play: true },
      f.a,
    );
    await sameEntryNext(f);
    const source = f.playback.openSource(
      entry.id,
      f.player.status().generation,
    )!;
    assert(f.playback.bindSource(source, 1n, 1n));
    f.playback.pause(f.a);
    selecting = Promise.resolve(f.playback.next(f.b));
    release.resolve();
    await selecting;
    assertEquals(
      f.playback.openSource(entry.id, f.player.status().generation)?.startMs,
      900000,
    );
    await f.progress.drain();
    assertEquals(f.saved().ownerUserId, f.b.userId);
    assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 601000);
    assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 900000);
  } finally {
    release.resolve();
    await selecting?.catch(() => {});
    detach();
    await f.close();
  }
});

Deno.test('podcast same-entry Next: natural promotion revalidates preparation before live traversal exhausts', async () => {
  let hold = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture({
    hasPlaybackTarget: () => true,
    async preparePlayback() {
      if (hold) {
        entered.resolve();
        await release.promise;
      }
    },
  });
  let selecting: Promise<unknown> | undefined;
  const positions: number[] = [];
  const resume = f.progress.resumePosition;
  f.progress.resumePosition = async (...args) => {
    const position = await resume(...args);
    if (args[0] === f.b.userId) positions.push(position);
    return position;
  };
  try {
    const ref = f.media[1].reference;
    assert(ref.kind === 'episode');
    await f.progress.patch(f.b.userId!, ref.id, { positionMs: 900000 });
    const entries = await f.playback.queueAddSources(
      f.media,
      { play: true },
      f.a,
    );
    const first = f.playback.openSource(
      entries[0].id,
      f.player.status().generation,
    )!;
    const next = await f.playback.prepareNextSource(first);
    assert(next.status === 'read');
    assert(f.playback.admitSource(next.read));
    hold = true;
    selecting = Promise.resolve(f.playback.next(f.b));
    await entered.promise;
    assert(f.playback.reportSourceOutcome(first, 'eof'));
    await f.playback.advanceEnded();
    assertEquals(f.player.status().current?.id, entries[1].id);
    await f.progress.patch(f.b.userId!, ref.id, { positionMs: 1200000 });
    hold = false;
    release.resolve();
    await selecting;
    assertEquals(positions, [900000]);
    // Manual Next still traverses from the live current entry at publication.
    assertEquals(f.player.status().state, 'stop');
    assertEquals(f.saved().ownerUserId, null);
    await f.progress.drain();
    assertEquals(
      (await f.progress.get(f.b.userId!, ref.id))?.positionMs,
      1200000,
    );
  } finally {
    release.resolve();
    await selecting?.catch(() => {});
    await f.close();
  }
});

Deno.test('podcast live Next destination: natural promotion must not apply another episode offset', async () => {
  let hold = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture({
    hasPlaybackTarget: () => true,
    async preparePlayback() {
      if (hold) {
        entered.resolve();
        await release.promise;
      }
    },
  });
  let selecting: Promise<unknown> | undefined;
  try {
    const one = firstEpisode(f), two = f.media[1].reference;
    assert(two.kind === 'episode');
    await f.progress.patch(f.b.userId!, one, { positionMs: 1200000 });
    await f.progress.patch(f.b.userId!, two.id, { positionMs: 900000 });
    const entries = await f.playback.queueAddSources(
      [f.media[0], f.media[1], f.media[0]],
      { play: true },
      f.a,
    );
    const first = f.playback.openSource(
      entries[0].id,
      f.player.status().generation,
    )!;
    const next = await f.playback.prepareNextSource(first);
    assert(next.status === 'read');
    assert(f.playback.admitSource(next.read));
    hold = true;
    selecting = Promise.resolve(f.playback.next(f.b));
    await entered.promise;
    assert(f.playback.reportSourceOutcome(first, 'eof'));
    await f.playback.advanceEnded();
    assertEquals(f.player.status().current?.id, entries[1].id);
    hold = false;
    release.resolve();
    await selecting;
    const view = f.player.status();
    assertEquals(
      view.current?.id,
      entries[2].id,
      'preserve live Next traversal',
    );
    assertEquals(
      f.playback.openSource(entries[2].id, view.generation)?.startMs,
      1200000,
    );
    assertEquals(f.saved().ownerUserId, f.b.userId);
  } finally {
    release.resolve();
    await selecting?.catch(() => {});
    await f.close();
  }
});

for (const direction of ['next', 'previous'] as const) {
  for (const phase of ['resume', 'resolve', 'targets'] as const) {
    Deno.test(`podcast live Next destination: ${direction} promotion during ${phase} binds actual episode and person`, async () => {
      let hold = false;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      async function barrier(at: typeof phase) {
        if (hold && at === phase) {
          entered.resolve();
          await release.promise;
        }
      }
      const f = await fixture({
        hasPlaybackTarget: () => true,
        preparePlayback: () => barrier('targets'),
      }, {
        async resolveQueueReference(reference) {
          await barrier('resolve');
          return f.media.find((item) =>
            item.reference.kind === reference.kind &&
            'id' in reference && 'id' in item.reference &&
            item.reference.id === reference.id
          ) ?? null;
        },
      });
      const resume = f.progress.resumePosition;
      f.progress.resumePosition = async (...args) => {
        if (args[0] === f.b.userId) await barrier('resume');
        return await resume(...args);
      };
      let selecting: Promise<unknown> | undefined;
      try {
        const one = firstEpisode(f), two = f.media[1].reference;
        assert(two.kind === 'episode');
        await f.progress.patch(f.b.userId!, one, { positionMs: 1200000 });
        await f.progress.patch(f.b.userId!, two.id, { positionMs: 900000 });
        const entries = await f.playback.queueAddSources(
          [f.media[0], f.media[1], f.media[0]],
          { play: true },
          f.a,
        );
        if (direction === 'previous') {
          await f.playback.playEntry(entries[1].id, f.a);
        }
        const first = f.playback.openSource(
          f.player.status().current!.id,
          f.player.status().generation,
        )!;
        const next = await f.playback.prepareNextSource(first);
        assert(next.status === 'read');
        assert(f.playback.admitSource(next.read));
        hold = true;
        selecting = Promise.resolve(f.playback[direction](f.b));
        await entered.promise;
        assert(f.playback.reportSourceOutcome(first, 'eof'));
        await f.playback.advanceEnded();
        assertEquals(
          f.player.status().current?.id,
          entries[direction === 'next' ? 1 : 2].id,
        );
        hold = false;
        release.resolve();
        await selecting;
        const destination = entries[direction === 'next' ? 2 : 1];
        const view = f.player.status();
        const source = f.playback.openSource(destination.id, view.generation)!;
        assertEquals(
          view.current?.id,
          destination.id,
          'preserve live traversal',
        );
        assertEquals(view.current?.reference, destination.reference);
        assertEquals(view.current?.facts, destination.facts);
        assertEquals(source.entryId, destination.id);
        assertEquals(source.startMs, direction === 'next' ? 1200000 : 900000);
        assertEquals(f.saved().ownerUserId, f.b.userId);
        await f.progress.drain();
        assertEquals(
          (await f.progress.get(f.b.userId!, one))?.positionMs,
          1200000,
        );
        assertEquals(
          (await f.progress.get(f.b.userId!, two.id))?.positionMs,
          900000,
        );
      } finally {
        release.resolve();
        await selecting?.catch(() => {});
        await f.close();
      }
    });
  }
}

for (const direction of ['next', 'previous'] as const) {
  for (const phase of ['resume', 'resolve', 'targets'] as const) {
    Deno.test(`consume navigation anchor: ${direction} promotion during ${phase} preserves admission outcome`, async () => {
      let hold = false;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const waits: string[] = [];
      async function barrier(at: typeof phase) {
        if (hold && at === phase) {
          waits.push(at);
          entered.resolve();
          await release.promise;
        }
      }
      const f = await fixture({
        hasPlaybackTarget: () => true,
        preparePlayback: () => barrier('targets'),
      }, {
        async resolveQueueReference(reference) {
          await barrier('resolve');
          return f.media.find((item) =>
            item.reference.kind === reference.kind &&
            'id' in reference && 'id' in item.reference &&
            item.reference.id === reference.id
          ) ?? null;
        },
      });
      const resume = f.progress.resumePosition;
      const lookups: { owner: string; episode: string }[] = [];
      const writes: {
        owner: string;
        episode: string;
        positionMs: number;
        isPlayed: boolean;
      }[] = [];
      let selecting: Promise<unknown> | undefined;
      try {
        const facts = f.media[0].facts;
        assert(facts.kind === 'episode');
        await f.store.podcasts.saveFeed(facts.channelId, {
          title: 'Show',
          description: null,
          imageUrl: null,
          episodes: ['one', 'two', 'three'].map((guid) => ({
            guid,
            title: guid,
            description: null,
            publishDate: null,
            enclosureUrl: `https://podcast.test/${guid}.wav`,
            contentType: 'audio/wav',
            enclosureLength: null,
            duration: 3600,
          })),
        }, 2);
        const third = (await f.store.podcasts.episodes(facts.channelId))
          .find((episode) => episode.title === 'three')!;
        f.media.push({
          reference: { kind: 'episode', id: third.id },
          facts: { ...facts, title: 'three' },
        });
        const ids = f.media.map((item) => {
          assert(item.reference.kind === 'episode');
          return item.reference.id;
        });
        const names = new Map(ids.map((id, index) => [id, index + 1]));
        const alicePositions = [600000, 700000, 800000];
        const bobPositions = [1200000, 900000, 1500000];
        for (const [index, id] of ids.entries()) {
          await f.progress.patch(f.a.userId!, id, {
            positionMs: alicePositions[index],
          });
          await f.progress.patch(f.b.userId!, id, {
            positionMs: bobPositions[index],
          });
        }
        f.progress.resumePosition = async (owner, id) => {
          lookups.push({
            owner: owner === f.a.userId ? 'alice' : 'bob',
            episode: String(names.get(id)),
          });
          if (owner === f.b.userId) await barrier('resume');
          return await resume(owner, id);
        };
        const entries = await f.playback.queueAddSources(
          f.media,
          { play: true },
          f.a,
        );
        if (direction === 'previous') {
          await f.playback.playEntry(entries[1].id, f.a);
        }
        await f.playback.setConsume(true);
        const initial = f.player.status();
        const first = f.playback.openSource(
          initial.current!.id,
          initial.generation,
        )!;
        const next = await f.playback.prepareNextSource(first);
        assert(next.status === 'read');
        assert(f.playback.admitSource(next.read));
        const set = f.store.podcastProgress.set;
        f.store.podcastProgress.set = (owner, id, row) => {
          writes.push({
            owner: owner === f.a.userId ? 'alice' : 'bob',
            episode: String(names.get(id)),
            positionMs: row.positionMs,
            isPlayed: row.isPlayed,
          });
          return set(owner, id, row);
        };
        const before = {
          queue: f.player.queue().items.map(({ id }) => id),
          currentId: initial.current!.id,
          currentIndex: f.player.queue().items.findIndex((entry) =>
            entry.id === initial.current!.id
          ),
          admittedId:
            f.player.queue().items[f.player.traversalIndex(direction)].id,
          source: { entryId: first.entryId, startMs: first.startMs },
        };
        hold = true;
        selecting = Promise.resolve(f.playback[direction](f.b))
          .then(() => null, (error) => error);
        await entered.promise;
        const removedEntryId = f.player.successorPlan('natural').removedEntryId;
        assertEquals(removedEntryId, before.currentId);
        assert(f.playback.reportSourceOutcome(first, 'eof'));
        await f.playback.advanceEnded();
        const natural = f.player.status();
        const promoted = {
          queue: f.player.queue().items.map(({ id }) => id),
          currentId: natural.current!.id,
          currentIndex: f.player.queue().items.findIndex((entry) =>
            entry.id === natural.current!.id
          ),
          source: {
            entryId: next.read.source.entryId,
            startMs: next.read.source.startMs,
          },
        };
        assertEquals(promoted.currentId, next.read.source.entryId);
        assertEquals(
          promoted.source.startMs,
          direction === 'next' ? 700000 : 800000,
        );
        const command = f.playback.lastCommand();
        hold = false;
        release.resolve();
        const result = await selecting;
        if (direction === 'next') {
          assert(
            result instanceof Error && 'code' in result &&
              result.code === 'playback_cancelled',
          );
          assertEquals(f.player.status().current?.id, promoted.currentId);
          assertEquals(f.playback.lastCommand(), command);
          assertEquals(f.saved().ownerUserId, f.a.userId);
        } else {
          assertEquals(result, null);
          assertEquals(f.player.status().current?.id, entries[0].id);
          assertEquals(f.saved().ownerUserId, f.b.userId);
          assertEquals(f.playback.lastCommand()?.kind, 'previous');
        }
        const final = f.player.status();
        // A naturally promoted read is already claimed by the continuous
        // consumer; opening it a second time is deliberately refused.
        const source = direction === 'next'
          ? f.playback.sourcePlanView().playing
          : f.playback.openSource(final.current!.id, final.generation);
        assert(source && !source.signal.aborted);
        assertEquals(source.entryId, final.current!.id);
        assertEquals(
          source.startMs,
          direction === 'next' ? 700000 : bobPositions[0],
        );
        await f.progress.drain();
        const personal = await Promise.all(
          ids.map(async (id) => {
            const row = await f.progress.get(f.b.userId!, id);
            return { positionMs: row?.positionMs, isPlayed: row?.isPlayed };
          }),
        );
        assertEquals(personal.map((row) => row.positionMs), bobPositions);
        assertEquals(writes.filter((write) => write.owner === 'bob'), []);
        console.log(
          'CONSUME_TRACE',
          JSON.stringify({
            direction,
            phase,
            before,
            waits,
            removedEntryId,
            promoted,
            final: {
              outcome: direction === 'next' ? 'playback_cancelled' : 'success',
              queue: f.player.queue().items.map(({ id }) => id),
              currentId: final.current!.id,
              source: { entryId: source.entryId, startMs: source.startMs },
              owner: f.saved().ownerUserId === f.a.userId ? 'alice' : 'bob',
              command: f.playback.lastCommand()?.kind,
            },
            lookups,
            writes,
            personal,
          }),
        );
      } finally {
        release.resolve();
        await selecting;
        await f.close();
      }
    });
  }
}

for (const command of ['previous', 'restart'] as const) {
  Deno.test(`podcast same-entry Next controls: Bob ${command} retains Alice at zero`, async () => {
    const f = await fixture();
    try {
      const id = firstEpisode(f);
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
      await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
      f.progress.resumePosition = () => {
        throw new Error('same-current control must bypass personal lookup');
      };
      await f.playback[command](f.b);
      const view = f.player.status();
      assertEquals(f.saved().ownerUserId, f.a.userId);
      assertEquals(
        f.playback.openSource(view.current!.id, view.generation)?.startMs,
        0,
      );
      await f.progress.drain();
      assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 900000);
    } finally {
      await f.close();
    }
  });
}

Deno.test('podcast same-entry Next controls: repeat single alone still exhausts manual Next', async () => {
  const f = await fixture();
  try {
    await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
    await f.playback.setRepeat('single', f.a);
    await f.playback.next(f.b);
    assertEquals(f.player.status().state, 'stop');
    assertEquals(f.player.status().current, null);
  } finally {
    await f.close();
  }
});

Deno.test('podcast same-entry Next: known Bob selects his place on an unowned occurrence', async () => {
  const f = await fixture();
  try {
    const id = firstEpisode(f);
    await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
    const [entry] = await f.playback.queueAddSources([f.media[0]], {
      play: true,
    });
    await sameEntryNext(f);
    f.advance(1234);
    await f.playback.next(f.b);
    assertEquals(f.saved().ownerUserId, f.b.userId);
    assertEquals(
      f.playback.openSource(entry.id, f.player.status().generation)?.startMs,
      900000,
    );
    await f.progress.drain();
    assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 900000);
    assertEquals(await f.progress.get(f.a.userId!, id), null);
  } finally {
    await f.close();
  }
});

Deno.test('podcast same-entry Next controls: music keeps Alice ownership and restarts without podcast lookup', async () => {
  const f = await fixture();
  try {
    const song = {
      id: 'music',
      title: 'Music',
      durationMs: 3600000,
    } as SongRow;
    const [entry] = await f.playback.queueAddSources(
      [{
        reference: { kind: 'song', id: song.id },
        facts: { kind: 'song', song },
      }],
      { play: true },
      f.a,
    );
    await sameEntryNext(f);
    f.progress.resumePosition = () => {
      throw new Error('music must bypass podcast lookup');
    };
    f.advance(1234);
    await f.playback.next(f.b);
    assertEquals(f.saved().ownerUserId, f.a.userId);
    assertEquals(
      f.playback.openSource(entry.id, f.player.status().generation)?.startMs,
      0,
    );
  } finally {
    await f.close();
  }
});

for (const moved of [false, true]) {
  Deno.test(`podcast explicit current: nonempty addition selects Bob place, Alice moved=${moved}`, async () => {
    const f = await fixture();
    const id = firstEpisode(f);
    try {
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
      const bobBefore = await f.progress.get(f.b.userId!, id);
      const [entry] = await f.playback.queueAddSources(
        [f.media[0]],
        { play: true },
        f.a,
      );
      if (moved) f.advance(1234);
      else {
        f.playback.pause(f.a);
        await f.progress.drain();
      }
      await f.progress.patch(f.a.userId!, id, { positionMs: 2400000 });
      const aliceBefore = await f.progress.get(f.a.userId!, id);
      const added = await f.playback.queueAddSources(
        [f.media[1]],
        { play: true, playbackFromPosition: 0 },
        f.b,
      );
      assertEquals(added.length, 1);
      assert(added[0].id !== entry.id);
      assertEquals(added[0].reference, f.media[1].reference);
      assertEquals(f.playback.queueView().items, [entry, added[0]]);
      const view = f.player.status();
      assertEquals(view.current?.id, entry.id);
      assertEquals(f.saved().ownerUserId, f.b.userId);
      assertEquals(
        f.playback.openSource(entry.id, view.generation)?.startMs,
        900000,
      );
      await f.progress.drain();
      const aliceAfter = await f.progress.get(f.a.userId!, id);
      if (moved) assertEquals(aliceAfter?.positionMs, 601234);
      else assertEquals(aliceAfter, aliceBefore);
      assertEquals(await f.progress.get(f.b.userId!, id), bobBefore);
      await f.progress.patch(f.b.userId!, id, { positionMs: 1800000 });
      const newerBob = await f.progress.get(f.b.userId!, id);
      f.playback.pause(f.a);
      await f.progress.drain();
      assertEquals(await f.progress.get(f.b.userId!, id), newerBob);
      assertEquals(await f.progress.get(f.a.userId!, id), aliceAfter);
      // After real movement this occurrence belongs to Bob, not Alice.
      await f.playback.play(f.a);
      f.advance(1000);
      f.playback.pause(f.a);
      await f.progress.drain();
      assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 901000);
      assertEquals(await f.progress.get(f.a.userId!, id), aliceAfter);
    } finally {
      await f.close();
    }
  });
}

for (const path of ['entry', 'addition'] as const) {
  Deno.test(`podcast explicit current: ${path} held native bookmark saves outgoing only once`, async () => {
    const f = await fixture();
    const release = Promise.withResolvers<void>();
    const detach = f.playback.attachSink({
      cutoff(mapping, _intent, commit) {
        return release.promise.then(() =>
          commit({
            ...mapping,
            nextEpoch: 2n,
            admittedNs: 99n,
            progress: {
              ...mapping,
              sourceFrames: 44100n,
              capturedNs: 99n,
              status: 'scheduled',
              error: 'none',
            },
          })
        );
      },
    });
    let selecting: Promise<unknown> | undefined;
    let newer: Promise<unknown> | undefined;
    const id = firstEpisode(f);
    try {
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
      const [entry] = await f.playback.queueAddSources(
        [f.media[0]],
        { play: true },
        f.a,
      );
      const source = f.playback.openSource(
        entry.id,
        f.player.status().generation,
      )!;
      assert(f.playback.bindSource(source, 1n, 1n));
      f.playback.pause(f.a);
      newer = f.progress.patch(f.a.userId!, id, { positionMs: 2400000 });
      selecting = Promise.resolve(chooseCurrent(f, path, f.b));
      release.resolve();
      const expected = await newer;
      await selecting;
      await f.progress.drain();
      assertEquals(await f.progress.get(f.a.userId!, id), expected);
      assertEquals(f.saved().ownerUserId, f.b.userId);
      assertEquals(
        f.playback.openSource(entry.id, f.player.status().generation)?.startMs,
        900000,
      );
    } finally {
      release.resolve();
      await newer;
      await selecting?.catch(() => {});
      detach();
      await f.close();
    }
  });
  for (const originallyCurrent of [false, true]) {
    Deno.test(`podcast explicit current: ${path} live natural promotion reclassifies originallyCurrent=${originallyCurrent}`, async () => {
      let hold = false;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const f = await fixture({
        hasPlaybackTarget: () => true,
        async preparePlayback() {
          if (hold) {
            entered.resolve();
            await release.promise;
          }
        },
      });
      let selecting: Promise<unknown> | undefined;
      try {
        const index = originallyCurrent ? 0 : 1;
        const reference = f.media[index].reference;
        assert(reference.kind === 'episode');
        await f.progress.patch(f.a.userId!, reference.id, {
          positionMs: 900000,
        });
        const entries = await f.playback.queueAddSources(
          f.media,
          { play: true },
          f.a,
        );
        const first = f.playback.openSource(
          entries[0].id,
          f.player.status().generation,
        )!;
        const next = await f.playback.prepareNextSource(first);
        assert(next.status === 'read');
        assert(f.playback.admitSource(next.read));
        hold = true;
        selecting = Promise.resolve(
          path === 'entry'
            ? f.playback.playEntry(entries[index].id, f.a)
            : f.playback.queueAddSources([], {
              play: true,
              playbackFromPosition: index,
            }, f.a),
        );
        const cancelled = path === 'addition'
          ? assertRejects(() => selecting!, Error, 'cancelled')
          : undefined;
        void cancelled?.catch(() => {});
        await entered.promise;
        assert(f.playback.reportSourceOutcome(first, 'eof'));
        await f.playback.advanceEnded();
        assertEquals(f.player.status().current?.id, entries[1].id);
        if (originallyCurrent) {
          // Completed Alice/one now has a fresh personal place from elsewhere.
          await f.progress.drain();
          await f.progress.patch(f.a.userId!, reference.id, {
            positionMs: 1200000,
          });
        }
        hold = false;
        release.resolve();
        if (cancelled) {
          await cancelled;
          assertEquals(f.player.status().current?.id, entries[1].id);
          assertEquals(f.saved().ownerUserId, f.a.userId);
          return;
        }
        await selecting;
        assertEquals(f.player.status().current?.id, entries[index].id);
        assertEquals(f.saved().ownerUserId, f.a.userId);
        assertEquals(
          f.playback.openSource(entries[index].id, f.player.status().generation)
            ?.startMs,
          originallyCurrent ? 1200000 : 0,
        );
      } finally {
        release.resolve();
        await selecting?.catch(() => {});
        await f.close();
      }
    });
  }
  for (const moved of [false, true]) {
    for (const row of ['place', 'none', 'played'] as const) {
      Deno.test(`podcast explicit current: ${path} Bob ${row}, Alice moved=${moved}`, async () => {
        const f = await fixture();
        const id = firstEpisode(f);
        try {
          await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
          if (row !== 'none') {
            await f.progress.patch(f.b.userId!, id, {
              positionMs: 900000,
            });
            if (row === 'played') {
              await f.progress.patch(f.b.userId!, id, { isPlayed: true });
            }
          }
          const bobBefore = await f.progress.get(f.b.userId!, id);
          const [entry] = await f.playback.queueAddSources(
            [f.media[0]],
            { play: true },
            f.a,
          );
          if (moved) f.advance(1234);
          else {
            f.playback.pause(f.a);
            await f.progress.drain();
          }
          await f.progress.patch(f.a.userId!, id, { positionMs: 2400000 });
          const aliceBefore = await f.progress.get(f.a.userId!, id);
          await chooseCurrent(f, path, f.b);
          const view = f.player.status();
          assertEquals(view.current?.id, entry.id);
          assertEquals(f.saved().ownerUserId, f.b.userId);
          assertEquals(
            f.playback.openSource(entry.id, view.generation)?.startMs,
            row === 'place' ? 900000 : 0,
          );
          await f.progress.drain();
          const aliceAfter = await f.progress.get(f.a.userId!, id);
          if (moved) assertEquals(aliceAfter?.positionMs, 601234);
          else assertEquals(aliceAfter, aliceBefore);
          assertEquals(await f.progress.get(f.b.userId!, id), bobBefore);
          // A personal selection is a baseline, not a same-entry restart.
          await f.progress.patch(f.b.userId!, id, { positionMs: 1800000 });
          const newerBob = await f.progress.get(f.b.userId!, id);
          f.playback.pause(f.a);
          await f.progress.drain();
          assertEquals(await f.progress.get(f.b.userId!, id), newerBob);
          assert(
            !JSON.stringify(f.playback.queueView()).includes('ownerUserId'),
          );
        } finally {
          await f.close();
        }
      });
    }
  }
  for (const chooser of ['owner', 'unknown'] as const) {
    Deno.test(`podcast explicit current: ${path} ${chooser} retains restart and owner`, async () => {
      const f = await fixture();
      const id = firstEpisode(f);
      try {
        await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
        const [entry] = await f.playback.queueAddSources(
          [f.media[0]],
          { play: true },
          f.a,
        );
        f.progress.resumePosition = () => {
          throw new Error('same-owner/unknown restart must bypass lookup');
        };
        await chooseCurrent(f, path, chooser === 'owner' ? f.a : undefined);
        assertEquals(f.saved().ownerUserId, f.a.userId);
        assertEquals(
          f.playback.openSource(entry.id, f.player.status().generation)
            ?.startMs,
          0,
        );
        f.playback.pause(f.b);
        await f.progress.drain();
        assertEquals((await f.progress.get(f.a.userId!, id))?.positionMs, 0);
        assertEquals(await f.progress.get(f.b.userId!, id), null);
      } finally {
        await f.close();
      }
    });
  }
  Deno.test(`podcast explicit current: ${path} known chooser resumes unowned current`, async () => {
    const f = await fixture();
    const id = firstEpisode(f);
    try {
      await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
      const [entry] = await f.playback.queueAddSources(
        [f.media[0]],
        { play: true },
      );
      f.advance(600000);
      await chooseCurrent(f, path, f.b);
      assertEquals(f.saved().ownerUserId, f.b.userId);
      assertEquals(
        f.playback.openSource(entry.id, f.player.status().generation)?.startMs,
        900000,
      );
      await f.progress.drain();
      assertEquals(await f.progress.get(f.a.userId!, id), null);
    } finally {
      await f.close();
    }
  });
  for (const barrier of ['resume', 'targets'] as const) {
    Deno.test(`podcast explicit current: ${path} held ${barrier} loses to live owner choice without late capture`, async () => {
      let hold = false;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const f = await fixture({
        hasPlaybackTarget: () => true,
        async preparePlayback() {
          if (hold && barrier === 'targets') {
            entered.resolve();
            await release.promise;
          }
        },
      });
      const id = firstEpisode(f);
      const resume = f.progress.resumePosition;
      f.progress.resumePosition = async (...args) => {
        if (hold && barrier === 'resume') {
          entered.resolve();
          await release.promise;
        }
        return await resume(...args);
      };
      let selecting: Promise<unknown> | undefined;
      try {
        await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
        await f.progress.patch(f.b.userId!, id, { positionMs: 900000 });
        await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
        f.advance(1234);
        hold = true;
        selecting = Promise.resolve(chooseCurrent(f, path, f.b));
        const rejected = assertRejects(() => selecting!, Error, 'cancelled');
        void rejected.catch(() => {});
        // Original entry path never reaches resume; use target admission there
        // for the pre-correction red rather than waiting on an absent call.
        if (barrier === 'resume') {
          await Promise.race([
            entered.promise,
            selecting.then(() => {
              throw new Error('Bob current selection bypassed personal resume');
            }),
          ]);
        } else await entered.promise;
        hold = false;
        await f.playback.playEntry(f.player.status().current!.id, f.a);
        const winner = f.player.status();
        const source = f.playback.openSource(
          winner.current!.id,
          winner.generation,
        )!;
        release.resolve();
        await rejected;
        await f.progress.drain();
        assertEquals(f.saved().ownerUserId, f.a.userId);
        assertEquals(f.player.status().generation, winner.generation);
        assert(!source.signal.aborted);
        assertEquals(source.startMs, 0);
        assertEquals(
          (await f.progress.get(f.b.userId!, id))?.positionMs,
          900000,
        );
        assertEquals(
          (await f.progress.get(f.a.userId!, id))?.positionMs,
          600000,
        );
      } finally {
        release.resolve();
        await selecting?.catch(() => {});
        await f.close();
      }
    });
  }
  Deno.test(`podcast explicit current: ${path} resume failure preserves owner/source/private rows`, async () => {
    const f = await fixture();
    const id = firstEpisode(f);
    try {
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
      const view = f.player.status();
      const source = f.playback.openSource(view.current!.id, view.generation)!;
      const expected = await f.progress.get(f.a.userId!, id);
      f.progress.resumePosition = () =>
        Promise.reject(new Error('read failed'));
      await assertRejects(
        () => Promise.resolve(chooseCurrent(f, path, f.b)),
        Error,
        'read failed',
      );
      assertEquals(f.saved().ownerUserId, f.a.userId);
      assertEquals(f.player.status().generation, view.generation);
      assert(!source.signal.aborted);
      await f.progress.drain();
      assertEquals(await f.progress.get(f.a.userId!, id), expected);
    } finally {
      await f.close();
    }
  });
}

Deno.test('podcast explicit current: entry revalidates after preparation resolves before publication', async () => {
  let hold = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture({
    hasPlaybackTarget: () => true,
    preparePlayback() {
      if (!hold) return Promise.resolve();
      entered.resolve();
      return release.promise;
    },
  });
  let selecting: Promise<unknown> | undefined;
  try {
    const entries = await f.playback.queueAddSources(
      f.media,
      { play: true },
      f.a,
    );
    const first = f.playback.openSource(
      entries[0].id,
      f.player.status().generation,
    )!;
    const next = await f.playback.prepareNextSource(first);
    assert(next.status === 'read');
    assert(f.playback.admitSource(next.read));
    hold = true;
    selecting = Promise.resolve(f.playback.playEntry(entries[0].id, f.a));
    const rejected = assertRejects(
      () => selecting!,
      Error,
      'late lookup failed',
    );
    void rejected.catch(() => {});
    await entered.promise;
    f.progress.resumePosition = () =>
      Promise.reject(new Error('late lookup failed'));
    // This continuation runs after prepare's await, before its publication
    // callback. The admitted source may naturally promote under the same lane.
    const promoting = release.promise.then(async () => {
      assert(f.playback.reportSourceOutcome(first, 'eof'));
      await f.playback.advanceEnded();
    });
    release.resolve();
    await promoting;
    await rejected;
    assertEquals(f.player.status().current?.id, entries[1].id);
    assertEquals(f.saved().ownerUserId, f.a.userId);
  } finally {
    release.resolve();
    await selecting?.catch(() => {});
    await f.close();
  }
});

Deno.test('podcast playback: Previous and jumps select personal offsets, same-current Previous retains owner at zero', async () => {
  const f = await fixture();
  const ids = f.media.map((m) =>
    m.reference.kind === 'episode' ? m.reference.id : ''
  );
  try {
    await f.progress.patch(f.a.userId!, ids[0], { positionMs: 600000 });
    await f.progress.patch(f.b.userId!, ids[0], { positionMs: 1500000 });
    await f.playback.queueAddSources(f.media, { play: true }, f.a);
    await f.playback.previous(f.b);
    assertEquals(f.player.status().itemProgressMs, 0);
    assertEquals(f.saved().ownerUserId, f.a.userId);
    await f.playback.next(f.a);
    await f.playback.previous(f.b);
    assertEquals(f.player.status().itemProgressMs, 1500000);
    assertEquals(f.saved().ownerUserId, f.b.userId);
    await f.playback.queueAddSources([], {
      play: true,
      playbackFromPosition: 1,
    }, f.a);
    assertEquals(f.saved().ownerUserId, f.a.userId);
    await f.playback.queueAddSources([], {
      play: true,
      playbackFromPosition: 0,
    }, f.b);
    assertEquals(f.player.status().itemProgressMs, 1500000);
    assertEquals(f.saved().ownerUserId, f.b.userId);
  } finally {
    await f.close();
  }
});

Deno.test('podcast playback: cancelled selector cannot transfer owner or publish speculative progress', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const resume = f.progress.resumePosition;
  let held = false;
  f.progress.resumePosition = async (...args) => {
    if (held) {
      entered.resolve();
      await release.promise;
    }
    return await resume(...args);
  };
  try {
    await f.playback.queueAddSources(f.media, { play: true }, f.a);
    f.advance(1000);
    held = true;
    const selecting = Promise.resolve(f.playback.next(f.b));
    const rejected = assertRejects(() => selecting, Error, 'cancelled');
    await entered.promise;
    await f.playback.seek({ positionMs: 700000 }, f.b);
    release.resolve();
    await rejected;
    assertEquals(f.saved().ownerUserId, f.a.userId);
    assertEquals(f.player.status().itemProgressMs, 700000);
    await f.progress.drain();
    const id = f.media[1].reference.kind === 'episode'
      ? f.media[1].reference.id
      : '';
    assertEquals(await f.progress.get(f.b.userId!, id), null);
  } finally {
    release.resolve();
    await f.close();
  }
});

for (const sameUser of [false, true]) {
  Deno.test(`podcast playback: two players keep independent positions and last accepted owner save (same user=${sameUser})`, async () => {
    const f = await fixture();
    const otherPlayer = createPlayer({ now: () => 0, monotonicNow: () => 0 });
    const other = createPlayback({
      player: otherPlayer,
      cfg: {},
      library: { getSong: () => Promise.resolve(null) },
      nowPlaying: {} as NowPlaying,
      podcastProgress: f.progress,
    });
    const id = f.media[0].reference.kind === 'episode'
      ? f.media[0].reference.id
      : '';
    try {
      await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
      await f.progress.patch(f.b.userId!, id, { positionMs: 1500000 });
      await f.playback.queueAddSources([f.media[0]], { play: true }, f.a);
      await other.queueAddSources(
        [f.media[0]],
        { play: true },
        sameUser ? f.a : f.b,
      );
      await f.playback.seek({ positionMs: 700000 }, f.b);
      f.playback.pause(f.b);
      await other.seek({ positionMs: 1600000 }, f.a);
      other.pause(f.a);
      await f.progress.drain();
      assertEquals(f.player.status().itemProgressMs, 700000);
      assertEquals(otherPlayer.status().itemProgressMs, 1600000);
      assertEquals(
        (await f.progress.get(f.a.userId!, id))?.positionMs,
        sameUser ? 1600000 : 700000,
      );
      assertEquals(
        (await f.progress.get(f.b.userId!, id))?.positionMs,
        sameUser ? 1500000 : 1600000,
      );
      await f.progress.patch(f.a.userId!, id, { positionMs: 0 });
      assertEquals(f.player.status().itemProgressMs, 700000);
      assertEquals(otherPlayer.status().itemProgressMs, 1600000);
    } finally {
      await other.close();
      await f.close();
    }
  });
}

Deno.test('podcast playback: repeat reader starts at zero and natural owner survives', async () => {
  const f = await fixture();
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    const [entry] = await f.playback.queueAddSources([f.media[0]], {
      play: true,
    }, f.a);
    await f.playback.setRepeat('single', f.b);
    const source = f.playback.openSource(
      entry.id,
      f.player.status().generation,
    )!;
    const next = await f.playback.prepareNextSource(source);
    assert(next.status === 'read');
    assertEquals(next.read.source.startMs, 0);
    assert(f.playback.admitSource(next.read));
    assert(f.playback.reportSourceOutcome(source, 'eof'));
    await f.playback.advanceEnded();
    assertEquals(f.saved().ownerUserId, f.a.userId);
    assertEquals(f.player.status().itemProgressMs, 0);
    await f.progress.drain();
    assertEquals((await f.progress.get(f.a.userId!, id))?.isPlayed, true);
    assertEquals(await f.progress.get(f.b.userId!, id), null);
  } finally {
    await f.close();
  }
});

Deno.test('podcast playback: a missing station fallback to an episode resolves the selected owner offset', async () => {
  const f = await fixture();
  const playback = createPlayback({
    player: f.player,
    cfg: {},
    nowPlaying: {} as NowPlaying,
    library: { getSong: () => Promise.resolve(null) },
    podcastProgress: f.progress,
    resolveQueueReference: (reference) =>
      Promise.resolve(
        reference.kind === 'episode' ? f.media[0] : null,
      ),
  });
  const station: QueueMedia = {
    reference: { kind: 'station', id: 'gone' },
    facts: {
      kind: 'web',
      url: 'http://radio.test/gone',
      title: null,
      artistName: null,
      durationMs: null,
      mode: 'live',
      seekable: false,
      streamTitle: null,
      streamUrl: null,
    },
  };
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  try {
    await f.progress.patch(f.b.userId!, id, { positionMs: 1500000 });
    const entries = await playback.queueAddSources([station, f.media[0]]);
    await playback.play(f.b);
    assertEquals(f.player.status().current?.id, entries[1].id);
    assertEquals(
      playback.openSource(entries[1].id, f.player.status().generation)?.startMs,
      1500000,
    );
  } finally {
    await playback.close();
    await f.close();
  }
});

Deno.test('podcast playback: queue submission binds selector identity before asynchronous resolution', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const playback = createPlayback({
    player: f.player,
    cfg: {},
    nowPlaying: {} as NowPlaying,
    library: { getSong: () => Promise.resolve(null) },
    podcastProgress: f.progress,
    hasEpisodeCopy: () => Promise.resolve(true),
    async resolveQueueReference() {
      entered.resolve();
      await release.promise;
      return f.media[0];
    },
  });
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  try {
    await f.progress.patch(f.a.userId!, id, { positionMs: 600000 });
    await f.progress.patch(f.b.userId!, id, { positionMs: 1500000 });
    const source = { ...f.a };
    const adding = playback.queueAddReferences([f.media[0].reference], {
      play: true,
    }, source);
    await entered.promise;
    source.userId = f.b.userId;
    release.resolve();
    await adding;
    assertEquals(f.player.status().itemProgressMs, 600000);
  } finally {
    release.resolve();
    await playback.close();
    await f.close();
  }
});

Deno.test('podcast playback: leaving non-episode media never captures the incoming episode for the outgoing owner', async () => {
  const f = await fixture();
  const id = f.media[0].reference.kind === 'episode'
    ? f.media[0].reference.id
    : '';
  const web: QueueMedia = {
    reference: { kind: 'url', url: 'http://radio.test/finite' },
    facts: {
      kind: 'web',
      url: 'http://radio.test/finite',
      title: null,
      artistName: null,
      durationMs: 60000,
      mode: 'finite',
      seekable: true,
      streamTitle: null,
      streamUrl: null,
    },
  };
  try {
    await f.progress.patch(f.b.userId!, id, { positionMs: 1500000 });
    await f.playback.queueAddSources([web, f.media[0]], { play: true }, f.a);
    await f.playback.next(f.b);
    await f.progress.drain();
    assertEquals(await f.progress.get(f.a.userId!, id), null);
    assertEquals((await f.progress.get(f.b.userId!, id))?.positionMs, 1500000);
  } finally {
    await f.close();
  }
});

for (const durationMs of [6000, null]) {
  Deno.test(`podcast playback: actual decoder consumes resumed and natural source offsets (${durationMs})`, async () => {
    const f = await fixture();
    const dir = await Deno.makeTempDir({ prefix: 'progress-pcm-' });
    const bytes = wave(44100 * 6, 9000);
    const path = `${dir}/episode.wav`;
    await Deno.writeFile(path, bytes);
    const sources = createPlaybackSource({
      media: createMedia(),
      acquireEpisode: () =>
        Promise.resolve({ path, release: () => Promise.resolve() }),
    });
    const ids = f.media.map((m) =>
      m.reference.kind === 'episode' ? m.reference.id : ''
    );
    const media = f.media.map((item) => ({
      ...item,
      facts: { ...item.facts, durationMs },
    })) as QueueMedia[];
    async function decode(
      source: NonNullable<ReturnType<typeof f.playback.openSource>>,
      item: QueueMedia,
    ) {
      const pcm = await sources.open(item, {
        signal: source.signal,
        startMs: source.startMs,
      });
      assert(pcm);
      const parts: Uint8Array[] = [];
      try {
        for await (const chunk of pcm) parts.push(chunk);
        const output = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let offset = 0;
        for (const chunk of parts) {
          output.set(chunk, offset);
          offset += chunk.length;
        }
        assertEquals(
          output,
          bytes.subarray(
            44 + Number(pcmOrigin({ startMs: source.startMs })) * 4,
          ),
        );
      } finally {
        await pcm.return();
        await pcm.completion;
      }
    }
    try {
      await f.progress.patch(f.a.userId!, ids[0], { positionMs: 1500 });
      await f.progress.patch(f.a.userId!, ids[1], { positionMs: 2500 });
      const [entry] = await f.playback.queueAddSources(
        media,
        { play: true },
        f.a,
      );
      const source = f.playback.openSource(
        entry.id,
        f.player.status().generation,
      )!;
      assertEquals(source.startMs, 1500);
      await decode(source, media[0]);
      const next = await f.playback.prepareNextSource(source);
      assert(next.status === 'read');
      assertEquals(next.read.source.startMs, 2500);
      await decode(next.read.source, media[1]);
      await f.playback.seek({ positionMs: 3500 }, f.b);
      const sought = f.playback.openSource(
        entry.id,
        f.player.status().generation,
      )!;
      assertEquals(sought.startMs, 3500);
      await decode(sought, media[0]);
    } finally {
      await f.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
