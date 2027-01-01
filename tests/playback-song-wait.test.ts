// The lines about a song which is due and cannot start: real decoder, real
// native library, simulated speaker. Only the clock of the wait is by hand.
import { assert, assertEquals } from '@std/assert';
import { nativeHttpFixture } from './helpers/playback-native-http.ts';
import { captureLogs } from './helpers/logging.ts';
import { handClock } from './helpers/wait-clock.ts';
import { timelinePcm, timelineUntil } from './helpers/timeline-proof.ts';

type Options = Partial<Parameters<typeof nativeHttpFixture>[0]>;
type Fixture = Awaited<ReturnType<typeof nativeHttpFixture>>;

function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name: `song wait: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}
const isFirst = (path: string) => path.includes('/source.');
const isSecond = (path: string) => path.includes('/next-0.');

/** Songs A, B and C. The hold decides which of them has to wait. */
async function setup(hold: (gate: () => Promise<void>) => Options) {
  const gate = Promise.withResolvers<void>();
  const time = handClock(), logs = captureLogs();
  let held = 0;
  const f = await nativeHttpFixture({
    pcm: timelinePcm(4410),
    additionalPcm: [timelinePcm(4410, 2), timelinePcm(4410, 3)],
    log: logs.log,
    waitClock: time.clock,
    ...hold(() => {
      held++;
      return gate.promise;
    }),
  });
  await f.playback.queueAddReferences(
    f.songIds.map((id) => ({ kind: 'song' as const, id })),
    {},
  );
  const ids = f.playback.queueView().items.map((entry) => entry.id);
  void f.playback.play();
  const current = () => ids.indexOf(f.playback.playerView().current?.id ?? 0);
  return {
    ...time,
    f,
    ids,
    current,
    release: gate.resolve,
    fail: gate.reject,
    lines: () =>
      logs.records().filter((line) => line.event.startsWith('song_wait'))
        .map(({ level, event, song, waitingFor, outcome, waitMs, player }) => {
          assertEquals([player, waitMs], ['1', '5000']);
          const letter = 'ABC'[f.songIds.indexOf(song)];
          return `${level} ${event} ${letter} ${waitingFor ?? outcome}`;
        }),
    raw: () => logs.lines.join('\n'),
    /** Song A is due at once, song B when A has ended at the speaker. */
    due: (index: number) =>
      timelineUntil(
        'the held song is due',
        () =>
          held > 0 && time.running() === 1 &&
          (index === 0 || f.completions.some(({ source }) => source === 1n)),
      ),
    finished: () =>
      timelineUntil(
        'the queue is over',
        () => f.playback.playerView().state === 'stop',
      ),
    async close() {
      gate.resolve();
      await f.close();
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const openSecond = (gate: () => Promise<void>): Options => ({
  beforeDecode: async (path) => {
    if (isSecond(path)) await gate();
  },
});
const openFirst = (gate: () => Promise<void>): Options => ({
  beforeDecode: async (path) => {
    if (isFirst(path)) await gate();
  },
});

const holds: Record<string, (gate: () => Promise<void>) => Options> = {
  open: openSecond,
  read: (gate) => ({
    beforeDecodedHead: async (path) => {
      if (isSecond(path)) await gate();
    },
  }),
  first_sound: (gate) => ({
    append: async (request, append) => {
      if (request.source === 2n) await gate();
      return await append(request);
    },
  }),
};
for (const [waitingFor, hold] of Object.entries(holds)) {
  test(`the next song waits for "${waitingFor}" and then plays on`, async () => {
    const s = await setup(hold);
    try {
      await s.due(1);
      assertEquals([s.current(), s.lines()], [0, []]);
      s.pass(5000);
      const told = `warn song_waiting B ${waitingFor}`;
      assertEquals(s.lines(), [told]);
      assertEquals(s.f.playback.playerView().state, 'play');
      assertEquals(s.running(), 0);
      s.release();
      await s.finished();
      assertEquals(s.lines(), [told, 'notice song_wait_over B started']);
      assertEquals(
        s.f.audio.realAudio(s.f.receiver.sessions[0]).length,
        3 * 4410 * 4,
      );
      assertEquals(s.running(), 0);
      assert(!/\.wav|\/media\//.test(s.raw()), 'no path in the log');
    } finally {
      await s.close();
    }
  });
}

test('songs which start in time leave no line and no timer', async () => {
  const s = await setup(() => ({}));
  try {
    await s.finished();
    assertEquals([s.lines(), s.running()], [[], 0]);
  } finally {
    await s.close();
  }
});

test('a slow next file is no wait while the song before it plays', async () => {
  const last = Promise.withResolvers<void>();
  const s = await setup((gate) => ({
    ...openSecond(gate),
    completionPublication: async (source) => {
      if (source === 1n) await last.promise;
    },
  }));
  try {
    await timelineUntil('the first song is out', () => !!s.f.key);
    s.pass(60_000);
    assertEquals([s.lines(), s.running()], [[], 0]);
    last.resolve();
    await s.due(1);
    s.release();
    await s.finished();
    assertEquals([s.lines(), s.running()], [[], 0]);
  } finally {
    last.resolve();
    await s.close();
  }
});

test('silence which fills up the song before is no wait', async () => {
  const s = await setup((gate) => ({
    ...openSecond(gate),
    durations: [60_000],
  }));
  try {
    await s.due(1);
    s.pass(5000);
    assertEquals([s.lines(), s.running()], [[], 1]);
  } finally {
    await s.close();
  }
  assertEquals([s.lines(), s.running()], [[], 0]);
});

test('the first song somebody starts is told, too', async () => {
  const s = await setup(openFirst);
  try {
    await s.due(0);
    s.pass(5000);
    s.release();
    await s.finished();
    assertEquals(s.lines(), [
      'warn song_waiting A open',
      'notice song_wait_over A started',
    ]);
  } finally {
    await s.close();
  }
});

for (const [name, hold] of Object.entries({ A: openFirst, B: openSecond })) {
  test(`a file which fails in the end is told for song ${name}`, async () => {
    const s = await setup(hold);
    try {
      await s.due(name === 'A' ? 0 : 1);
      s.pass(5000);
      s.fail(new Error('the disk is gone'));
      await timelineUntil('its end is told', () => s.lines().length === 2);
      assertEquals(s.lines(), [
        `warn song_waiting ${name} open`,
        `notice song_wait_over ${name} failed`,
      ]);
      assertEquals(s.running(), 0);
    } finally {
      await s.close();
    }
  });
}

test('an output which fails ends the wait', async () => {
  const s = await setup((gate) => ({
    append: async (request, append) => {
      if (request.source !== 2n) return await append(request);
      await gate();
      throw new Error('the output is gone');
    },
  }));
  try {
    await s.due(1);
    s.pass(5000);
    s.release();
    await timelineUntil('its end is told', () => s.lines().length === 2);
    assertEquals(s.lines(), [
      'warn song_waiting B first_sound',
      'notice song_wait_over B failed',
    ]);
  } finally {
    await s.close();
  }
});

const ways: Record<string, (f: Fixture, id: number) => unknown> = {
  'a skip': (f) => f.playback.next(),
  'a stop': (f) => f.playback.stop(),
  'a pause': (f) => f.playback.pause(),
  'a queue edit': (f, id) => f.playback.queueRemove(id),
};
/** The held song leaves: its timer goes, and no line follows. */
async function leaves(s: Setup, index: number, way: string, told: string[]) {
  void ways[way](s.f, s.ids[index]);
  await timelineUntil(
    'the held song is no longer waited for',
    () => s.running() === 0 || s.current() !== index,
  );
  s.release();
  if (way === 'a skip' || way === 'a queue edit') await s.finished();
  else {
    const before = s.lines().length;
    assertEquals([before, s.running()], [told.length, 0]);
  }
  s.pass(60_000);
  assertEquals([s.lines(), s.running()], [told, 0]);
}
for (const way of Object.keys(ways)) {
  test(`${way} in time leaves no line and no timer`, async () => {
    const s = await setup(openSecond);
    try {
      await s.due(1);
      await leaves(s, 1, way, []);
    } finally {
      await s.close();
    }
  });
  test(`${way} after the line adds no other`, async () => {
    const s = await setup(openFirst);
    try {
      await s.due(0);
      s.pass(5000);
      await leaves(s, 0, way, ['warn song_waiting A open']);
    } finally {
      await s.close();
    }
  });
}

test('closing the server clears the timer', async () => {
  const s = await setup(openSecond);
  await s.due(1);
  const closing = s.close();
  await closing;
  s.pass(60_000);
  assertEquals([s.lines(), s.running()], [[], 0]);
});

test('an edit further down the queue does not repeat the line', async () => {
  const s = await setup(openSecond);
  try {
    await s.due(1);
    s.pass(5000);
    await s.f.playback.queueRemove(s.ids[2]);
    await s.f.playback.queueAddReferences(
      [{ kind: 'song', id: s.f.songIds[2] }],
      {},
    );
    s.pass(0);
    s.release();
    await s.finished();
    assertEquals(s.lines(), [
      'warn song_waiting B open',
      'notice song_wait_over B started',
    ]);
  } finally {
    await s.close();
  }
});
