import { assertEquals } from '@std/assert';
import {
  createEpisodeActions,
  episodeMenuPolicy,
  episodePlayDisabled,
  episodeProgressText,
} from '../web/src/client/episode-actions.ts';
import type { PlaybackTarget } from '../web/src/protocol/playback.ts';
import type { Episode, Podcast } from '../web/src/protocol/types.ts';
import {
  playbackFixture,
  settled,
  testPlayer,
} from './helpers/web-playback.ts';

const podcast: Pick<Podcast, 'id' | 'title'> = { id: 'show', title: 'Show' };
const episode: Episode = {
  id: 'episode /#',
  podcastId: podcast.id,
  title: 'Episode',
  description: null,
  publishedAtMs: null,
  durationMs: 60000,
  status: 'completed',
  artwork: null,
  streamUrl: '/copy',
  progress: { positionMs: 10000, isPlayed: false, changedAtMs: 1 },
};

for (const kind of ['local', 'household'] as const) {
  Deno.test(`episode Play disabled policy combines row removal and ${kind} busy state`, () => {
    const f = fixture();
    for (const removing of [false, true]) {
      for (const busy of [false, true]) {
        assertEquals(
          episodePlayDisabled(removing, {
            kind,
            state: { ...f.state, busy },
          }),
          removing || (kind === 'local' && busy),
        );
      }
    }
  });
}

for (
  const [name, row, text, startOver, mark] of [
    ['absent', { ...episode, progress: undefined }, '', false, true],
    ['null', { ...episode, progress: null }, '', false, true],
    [
      'zero',
      { ...episode, progress: { ...episode.progress!, positionMs: 0 } },
      '',
      false,
      true,
    ],
    ['started', episode, '0:50 left', true, true],
    [
      'boundary',
      { ...episode, progress: { ...episode.progress!, positionMs: 60000 } },
      '0:00 left',
      true,
      true,
    ],
    [
      'past end',
      { ...episode, progress: { ...episode.progress!, positionMs: 61000 } },
      '0:00 left',
      true,
      true,
    ],
    ['unknown', { ...episode, durationMs: null }, '', true, true],
    ['zero duration', { ...episode, durationMs: 0 }, '', true, true],
    [
      'played',
      { ...episode, progress: { ...episode.progress!, isPlayed: true } },
      'Played',
      false,
      false,
    ],
    [
      'played unknown',
      {
        ...episode,
        durationMs: null,
        progress: { ...episode.progress!, isPlayed: true },
      },
      'Played',
      false,
      false,
    ],
  ] as const
) {
  Deno.test(`episode display/menu policy: ${name}`, () => {
    assertEquals(episodeProgressText(row), text);
    assertEquals(
      episodeMenuPolicy(row, {
        progress: true,
        canPlay: true,
        targetKind: 'local',
        row: true,
      }),
      {
        startOver,
        queue: false,
        visible: true,
        mark: {
          value: mark,
          label: mark ? 'Mark as played' : 'Mark as not played',
        },
      },
    );
  });
}

Deno.test('episode menu policy retains row-only downloaded household queue actions and feature absence', () => {
  for (const progress of [false, true]) {
    for (const row of [false, true]) {
      for (const targetKind of ['household', 'local'] as const) {
        for (const streamUrl of [null, '/copy']) {
          for (const canPlay of [false, true]) {
            const policy = episodeMenuPolicy({ ...episode, streamUrl }, {
              progress,
              row,
              targetKind,
              canPlay,
            });
            const queue = row && targetKind === 'household' && !!streamUrl &&
              canPlay;
            assertEquals(policy.queue, queue);
            assertEquals(policy.visible, progress || queue);
            assertEquals(policy.startOver, progress);
            assertEquals(policy.mark?.value ?? null, progress ? true : null);
          }
        }
      }
    }
  }
});

function fixture() {
  const f = playbackFixture();
  const transport: unknown[] = [];
  const plays: unknown[] = [];
  const writes: unknown[] = [];
  const errors: unknown[] = [];
  let available = true;
  let seekHold: Promise<void> | undefined;
  let writeHold: Promise<void> | undefined;
  const state = {
    selectedId: 'browser',
    player: testPlayer({
      id: 'browser',
      state: 'paused',
      capabilities: { isLive: false, isSeekable: true },
      current: {
        kind: 'episode',
        episode: {
          ...episode,
          podcastTitle: podcast.title,
        },
        entryId: 'occurrence-1',
        playbackRate: 1,
      } as never,
    }),
    busy: false,
    hasQueueItems: false,
    volumeIntent: null,
  };
  const target = {
    kind: 'local',
    state,
    async seek(value: number) {
      transport.push(['seek', value]);
      await seekHold;
    },
    command(value: string) {
      transport.push(['command', value]);
      return Promise.resolve();
    },
  } satisfies Pick<PlaybackTarget, 'kind' | 'state' | 'seek' | 'command'>;
  let selected: Pick<PlaybackTarget, 'kind' | 'state' | 'seek' | 'command'> =
    target;
  const owner = createEpisodeActions({
    api: f.api,
    available: () => available,
    target: () => selected,
    async write(row, body) {
      writes.push([row.id, body]);
      await writeHold;
    },
    play(row, show) {
      plays.push([row.id, show.id]);
      return Promise.resolve();
    },
    reportError: (error) => errors.push(error),
  });
  return {
    ...f,
    owner,
    state,
    target,
    transport,
    plays,
    writes,
    errors,
    available(value: boolean) {
      available = value;
    },
    select(value: typeof selected) {
      selected = value;
    },
    holdSeek(value: Promise<void>) {
      seekHold = value;
    },
    holdWrite(value: Promise<void>) {
      writeHold = value;
    },
  };
}

for (const state of ['playing', 'paused'] as const) {
  Deno.test(`Start over seeks then plays the captured ${state} occurrence`, async () => {
    const f = fixture();
    f.state.player.state = state;
    await f.owner.startOver(episode, podcast);
    assertEquals(f.transport, [['seek', 0], ['command', 'play']]);
    assertEquals(f.writes, []);
    assertEquals(f.plays, []);
  });
}

Deno.test('Start over otherwise writes only zero then uses download-first Play', async () => {
  const f = fixture();
  f.state.player.current = null;
  const hold = Promise.withResolvers<void>();
  f.holdWrite(hold.promise);
  const done = f.owner.startOver(episode, podcast);
  assertEquals(f.writes, [[episode.id, { positionMs: 0 }]]);
  assertEquals(f.plays, []);
  hold.resolve();
  await done;
  assertEquals(f.plays, [[episode.id, podcast.id]]);
  assertEquals(f.transport, []);
});

for (
  const change of [
    'target',
    'selection',
    'successor',
    'session',
    'reset',
  ] as const
) {
  Deno.test(`held Start over seek cannot play after ${change} changes`, async () => {
    const f = fixture();
    const hold = Promise.withResolvers<void>();
    f.holdSeek(hold.promise);
    const done = f.owner.startOver(episode, podcast);
    if (change === 'target') f.select({ ...f.target, kind: 'household' });
    if (change === 'selection') f.state.selectedId = 'other';
    if (change === 'successor') {
      f.state.player.current!.entryId = 'occurrence-2';
    }
    if (change === 'session') f.api.advanceGeneration();
    if (change === 'reset') f.owner.reset();
    hold.resolve();
    await done;
    assertEquals(f.transport, [['seek', 0]]);
    assertEquals(f.plays, []);
  });
}

for (const change of ['target', 'selection', 'session', 'reset'] as const) {
  Deno.test(`held Start over write cannot start after ${change} changes`, async () => {
    const f = fixture();
    f.state.player.current = null;
    const hold = Promise.withResolvers<void>();
    f.holdWrite(hold.promise);
    const done = f.owner.startOver(episode, podcast);
    if (change === 'target') f.select({ ...f.target, kind: 'household' });
    if (change === 'selection') f.state.selectedId = 'other';
    if (change === 'session') f.api.advanceGeneration();
    if (change === 'reset') f.owner.reset();
    hold.resolve();
    await done;
    assertEquals(f.plays, []);
    assertEquals(f.transport, []);
  });
}

Deno.test('mark both ways only writes its flag, without transport or Play', async () => {
  const f = fixture();
  for (const isPlayed of [true, false]) await f.owner.mark(episode, isPlayed);
  assertEquals(f.writes, [
    [episode.id, { isPlayed: true }],
    [episode.id, { isPlayed: false }],
  ]);
  assertEquals(f.transport, []);
  assertEquals(f.plays, []);
});

Deno.test('episode actions reject unavailable/signed-out writes and report normal errors', async () => {
  const f = fixture();
  f.available(false);
  await f.owner.mark(episode, true);
  await f.owner.startOver(episode, podcast);
  assertEquals(f.writes, []);
  assertEquals(f.transport, []);
  assertEquals(f.errors.length, 2);
  f.available(true);
  f.state.player.current = null;
  f.holdWrite(Promise.reject(new Error('failed')));
  await f.owner.startOver(episode, podcast);
  await settled();
  assertEquals(f.errors.length, 3);
  assertEquals(f.plays, []);
});
