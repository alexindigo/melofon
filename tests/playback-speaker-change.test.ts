// Changing speakers during playback: real HTTP, reader, boot and native RAOP.
import { assert, assertEquals } from '@std/assert';
import { nativeHttpFixture } from './helpers/playback-native-http.ts';
import {
  timelineControl,
  timelinePcm,
  timelineUntil,
} from './helpers/timeline-proof.ts';

type Fixture = Awaited<ReturnType<typeof nativeHttpFixture>>;
type Control = Awaited<ReturnType<typeof timelineControl>>;

async function setup(
  options: Partial<Parameters<typeof nativeHttpFixture>[0]> = {},
) {
  const f = await nativeHttpFixture({
    pcm: timelinePcm(44100 * 4),
    additionalPcm: [2, 3, 4].map((seed) => timelinePcm(44100, seed)),
    receiverCount: 3,
    receiverSelection: [true, false, false],
    ...options,
  });
  return { f, control: await timelineControl(f) };
}

function speaker(f: Fixture, control: Control, method: string, id: string) {
  return f.fixture.json(
    `/api/v1/players/1/speakers/${id}`,
    method,
    {},
    control.credential,
  );
}

async function changeSpeaker(
  f: Fixture,
  control: Control,
  method: 'PUT' | 'DELETE',
  id: string,
) {
  const response = await speaker(f, control, method, id);
  const body = await response.text();
  assertEquals(response.status, method === 'PUT' ? 200 : 204, body);
}

function playedTo(f: Fixture, positionMs: number) {
  return timelineUntil(
    `${positionMs} ms played`,
    () => f.playback.playerView().itemProgressMs >= positionMs,
  );
}

/** The entries which became current, in order, until playback stops. */
async function playedEntries(f: Fixture) {
  const played: number[] = [];
  await timelineUntil('the queue finishes', () => {
    const { state, current } = f.playback.playerView();
    if (state !== 'play') return true;
    if (current && played.at(-1) !== current.id) played.push(current.id);
    return false;
  }, 40_000);
  return played;
}

function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name: `speaker change: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}

const changes: {
  name: string;
  selected: boolean[];
  change(f: Fixture, control: Control): Promise<void>;
}[] = [{
  name: 'selecting a second speaker',
  selected: [true, false, false],
  change: (f, control) => changeSpeaker(f, control, 'PUT', '2'),
}, {
  name: 'deselecting one of two speakers',
  selected: [true, true, false],
  change: (f, control) => changeSpeaker(f, control, 'DELETE', '2'),
}, {
  name: 'a changed speaker address',
  selected: [true, true, false],
  change(f) {
    const known = f.outputs.get('2');
    assert(known);
    f.outputs.register({ ...known, port: f.receivers[2].port });
    return Promise.resolve();
  },
}];

for (const { name, selected, change } of changes) {
  test(`${name} plays the rest of the queue`, async () => {
    const { f, control } = await setup({ receiverSelection: selected });
    try {
      await control.add();
      await control.command('play');
      const queued = f.playback.queueView().items.map(({ id }) => id);
      await playedTo(f, 300);
      await change(f, control);
      assertEquals(await playedEntries(f), queued);
      assertEquals(f.playback.playerView().state, 'stop');
    } finally {
      await f.close();
    }
  });
}

test('a later queue edit plays in the new order', async () => {
  const { f, control } = await setup();
  try {
    await control.add();
    await control.command('play');
    const [a, b, c, d] = f.playback.queueView().items.map(({ id }) => id);
    await playedTo(f, 300);
    await changeSpeaker(f, control, 'PUT', '2');
    // Keep the already prepared successor: moving it would restart the reader.
    await control.move(d, 2);
    assertEquals(await playedEntries(f), [a, b, d, c]);
    assertEquals(f.playback.playerView().state, 'stop');
  } finally {
    await f.close();
  }
});

test('a start still in preparation is cancelled', async () => {
  const held = Promise.withResolvers<void>();
  let starts = 0;
  const { f, control } = await setup({
    targetChecks: true,
    preparePlayback() {
      starts++;
      return held.promise;
    },
  });
  try {
    await control.add();
    const start = f.fixture.json(
      '/api/v1/players/1/play',
      'POST',
      {},
      control.credential,
    );
    await timelineUntil('the start is held', () => starts === 1);
    await changeSpeaker(f, control, 'PUT', '2');
    held.resolve();
    const response = await start;
    assertEquals(response.status, 409);
    assertEquals((await response.json()).code, 'playback_cancelled');
    assertEquals(f.playback.playerView().state, 'stop');
    assertEquals(f.opens, 0);
    await control.command('play');
    assertEquals(f.playback.playerView().state, 'play');
  } finally {
    held.resolve();
    await f.close();
  }
});

test('removing the last speaker pauses at the current position', async () => {
  const { f, control } = await setup({ targetChecks: true });
  try {
    await control.add();
    await control.command('play');
    const queued = f.playback.queueView().items.map(({ id }) => id);
    await playedTo(f, 300);
    await changeSpeaker(f, control, 'DELETE', '1');
    const paused = f.playback.playerView();
    assertEquals(paused.state, 'pause');
    assertEquals(paused.current?.id, queued[0]);
    assert(paused.itemProgressMs >= 300);
    assertEquals(f.playback.lastCommand()?.source.via, 'playback-target-loss');
    await changeSpeaker(f, control, 'PUT', '1');
    assertEquals(f.playback.playerView().state, 'pause');
    await control.command('play');
    assertEquals(await playedEntries(f), queued);
  } finally {
    await f.close();
  }
});

test('a cancelled Next leaves the server answering and playback restartable', async () => {
  const held = Promise.withResolvers<void>();
  const revoked = Promise.withResolvers<void>();
  let starts = 0;
  const { f, control } = await setup({
    targetChecks: true,
    // The reader asks for D only once C's decoder has opened.
    beforeDecode: (path) =>
      path.endsWith('/next-1.wav') ? revoked.promise : Promise.resolve(),
    // Play is ready at once; Next waits for its speaker.
    preparePlayback: () => ++starts === 2 ? held.promise : Promise.resolve(),
  });
  try {
    await control.add();
    await control.command('play');
    const [a, b, c, d] = f.playback.queueView().items.map(({ id }) => id);
    await playedTo(f, 300);
    const next = f.fixture.json(
      '/api/v1/players/1/next',
      'POST',
      {},
      control.credential,
    );
    await timelineUntil('Next is held', () => starts === 2);
    await changeSpeaker(f, control, 'PUT', '2');
    held.resolve();
    const response = await next;
    assertEquals(response.status, 409);
    assertEquals((await response.json()).code, 'playback_cancelled');
    revoked.resolve();

    // No command authorizes D. Everything already prepared plays out.
    assertEquals(await playedEntries(f), [a, b, c]);
    const stopped = await control.current();
    assertEquals(stopped.state, 'stopped');
    assertEquals(stopped.positionMs, 0);
    assertEquals(f.playback.playerView().current?.id, d);
    // The reader observes one receipt several times.
    const completed = new Map(
      f.completions.map(({ source, target, status }) => [
        source,
        { target, status },
      ]),
    );
    assertEquals([...completed.values()], [
      { target: 44100n * 4n, status: 'complete' },
      { target: 44100n, status: 'complete' },
      { target: 44100n, status: 'complete' },
    ], 'every prepared track reached its last frame');

    await control.command('play');
    assertEquals(await playedEntries(f), [d]);
    assertEquals(f.playback.playerView().state, 'stop');
  } finally {
    held.resolve();
    revoked.resolve();
    await f.close();
  }
});
