// The position belongs to the song. Speakers which join, drop out or return
// never move it back, and Pause keeps it.
import { assert, assertEquals } from '@std/assert';
import { nativeHttpFixture } from './helpers/playback-native-http.ts';
import {
  timelineControl,
  timelinePcm,
  timelineUntil,
} from './helpers/timeline-proof.ts';

type Fixture = Awaited<ReturnType<typeof nativeHttpFixture>>;
type Control = Awaited<ReturnType<typeof timelineControl>>;

function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name: `speaker position: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}

/** Holds a speaker's RECORD reply: connecting, but without a schedule. */
function heldSpeaker(receiver: number) {
  const reply = Promise.withResolvers<void>();
  let holding = false, entered = 0;
  return {
    hold: () => holding = true,
    release() {
      holding = false;
      reply.resolve();
    },
    get entered() {
      return entered;
    },
    async beforeRecordReply(index: number) {
      if (!holding || index !== receiver) return;
      entered++;
      await reply.promise;
    },
  };
}

/** Watches the shown position; it may stand still, but never go back. */
function watchPosition(f: Fixture) {
  let last = { entry: 0, ms: 0 };
  const falls: string[] = [];
  const look = () => {
    const { current, itemProgressMs: ms } = f.playback.playerView();
    const entry = current?.id ?? 0;
    if (entry === last.entry && ms < last.ms) falls.push(`${last.ms} to ${ms}`);
    last = { entry, ms };
  };
  const timer = setInterval(look, 5);
  const off = f.fixture.notify!.subscribe(look);
  return {
    get ms() {
      look();
      return last.ms;
    },
    stop() {
      clearInterval(timer);
      off();
      assertEquals(falls, [], 'the position never goes back');
    },
  };
}

const position = (f: Fixture) => f.playback.playerView().itemProgressMs;
const playedTo = (f: Fixture, ms: number) =>
  timelineUntil(`${ms} ms played`, () => position(f) >= ms);
const heard = (f: Fixture, receiver: number, session: number) =>
  timelineUntil(
    `speaker ${receiver + 1} plays`,
    () => (f.receivers[receiver].sessions[session]?.audioPackets ?? 0) > 50,
  );

async function join(f: Fixture, control: Control) {
  const response = await f.fixture.json(
    '/api/v1/players/1/speakers/2',
    'PUT',
    {},
    control.credential,
  );
  assertEquals(response.status, 200, await response.text());
}

/** Pause keeps the shown position, saves it, and Play resumes exactly there. */
async function pauseKeepsPlace(
  f: Fixture,
  control: Control,
  watch: ReturnType<typeof watchPosition>,
) {
  const shown = watch.ms;
  await control.command('pause');
  const saved = await f.saved();
  assertEquals(f.playback.playerView().state, 'pause');
  assert(position(f) >= shown, `paused at ${position(f)}, shown ${shown}`);
  assertEquals(saved?.positionMs, position(f));
  return async () => {
    const opened = f.origins.length;
    await control.command('play');
    await timelineUntil('the song reopens', () => f.origins.length > opened);
    assertEquals(f.origins[opened], saved!.positionMs);
    await playedTo(f, saved!.positionMs + 500);
  };
}

/** The first song ends by itself, the second plays, then playback stops. */
async function queuePlaysOut(f: Fixture) {
  const [, second] = f.playback.queueView().items;
  await timelineUntil('the next song plays', () => {
    const { state, current } = f.playback.playerView();
    assertEquals(state, 'play', 'the song ends without a pause');
    return current?.id === second.id;
  });
  await timelineUntil(
    'the queue ends',
    () => f.playback.playerView().state === 'stop',
  );
}

for (const pause of ['never', 'while it connects', 'after it joined']) {
  test(`a speaker joins mid-song, Pause ${pause}`, async () => {
    const speaker = heldSpeaker(1);
    const f = await nativeHttpFixture({
      pcm: timelinePcm(44100 * 20),
      receiverCount: 2,
      receiverSelection: [true, false],
      beforeRecordReply: speaker.beforeRecordReply,
      persist: true,
    });
    const watch = watchPosition(f);
    try {
      const control = await timelineControl(f);
      await control.add();
      await control.command('play');
      await playedTo(f, 1500);
      speaker.hold();
      await join(f, control);
      await timelineUntil('it connects', () => speaker.entered > 0);
      await playedTo(f, position(f) + 500);
      if (pause === 'while it connects') {
        const resume = await pauseKeepsPlace(f, control, watch);
        speaker.release();
        await resume();
        return;
      }
      speaker.release();
      await heard(f, 1, 0);
      await playedTo(f, position(f) + 500);
      if (pause === 'after it joined') {
        await (await pauseKeepsPlace(f, control, watch))();
      }
    } finally {
      speaker.release();
      watch.stop();
      await f.close();
    }
  });
}

for (const speakers of [2, 1]) {
  for (const pause of [false, true]) {
    test(`the ${speakers === 2 ? 'second of two speakers' : 'only speaker'} drops out and returns${pause ? ', Pause in the gap' : ''}`, async () => {
      const lost = speakers - 1;
      const speaker = heldSpeaker(lost);
      const f = await nativeHttpFixture({
        pcm: timelinePcm(44100 * 20),
        receiverCount: speakers,
        beforeRecordReply: speaker.beforeRecordReply,
        retryBackoffMs: [100, 100, 100, 100],
        persist: true,
      });
      const watch = watchPosition(f);
      try {
        const control = await timelineControl(f);
        await control.add();
        await control.command('play');
        await playedTo(f, 1500);
        await heard(f, lost, 0);
        speaker.hold();
        f.receivers[lost].drop();
        await timelineUntil('it reconnects', () => speaker.entered > 0);
        assert(watch.ms >= 1500);
        if (pause) {
          const resume = await pauseKeepsPlace(f, control, watch);
          speaker.release();
          await resume();
          return;
        }
        speaker.release();
        await heard(f, lost, 1);
        await playedTo(f, position(f) + 500);
        const shown = position(f);
        f.playback.checkpoint(); // Saves run once a second; save this moment.
        assert((await f.saved())!.positionMs >= shown);
      } finally {
        speaker.release();
        watch.stop();
        await f.close();
      }
    });
  }
}

test('the only speaker is replaced at another address mid-song', async () => {
  const speaker = heldSpeaker(1);
  const f = await nativeHttpFixture({
    pcm: timelinePcm(44100 * 7),
    additionalPcm: [timelinePcm(44100, 2)],
    receiverCount: 2,
    receiverSelection: [true, false],
    beforeRecordReply: speaker.beforeRecordReply,
  });
  const watch = watchPosition(f);
  try {
    const control = await timelineControl(f);
    await control.add();
    await control.command('play');
    await playedTo(f, 1500);
    speaker.hold();
    f.outputs.register({
      ...f.outputs.get('1')!,
      port: f.receivers[1].port,
    });
    await timelineUntil('it reconnects', () => speaker.entered > 0);
    // Nothing plays in the gap, yet the song keeps its place.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert(watch.ms >= 1500);
    speaker.release();
    await heard(f, 1, 0);
    await playedTo(f, position(f) + 500);
    await queuePlaysOut(f);
  } finally {
    speaker.release();
    watch.stop();
    await f.close();
  }
});

test('music moves to another speaker mid-song and the queue goes on', async () => {
  const f = await nativeHttpFixture({
    pcm: timelinePcm(44100 * 7),
    additionalPcm: [timelinePcm(44100, 2)],
    receiverCount: 2,
    receiverSelection: [true, false],
  });
  const watch = watchPosition(f);
  try {
    const control = await timelineControl(f);
    await control.add();
    await control.command('play');
    await playedTo(f, 1000);
    await join(f, control);
    await heard(f, 1, 0);
    const response = await f.fixture.json(
      '/api/v1/players/1/speakers/1',
      'DELETE',
      {},
      control.credential,
    );
    assertEquals(response.status, 204, await response.text());
    // Nobody left has played the whole song, and it still ends as usual.
    await queuePlaysOut(f);
  } finally {
    watch.stop();
    await f.close();
  }
});

test('a restart resumes at the saved position while speakers connect one by one', async () => {
  const directory = await Deno.makeTempDir({ prefix: 'speaker-position-' });
  const speaker = heldSpeaker(1);
  const options = {
    pcm: timelinePcm(44100 * 20),
    receiverCount: 2,
    persist: true,
    directory,
    storeDir: `${directory}/store`,
    beforeRecordReply: speaker.beforeRecordReply,
  };
  let f = await nativeHttpFixture(options);
  try {
    const control = await timelineControl(f);
    await control.add();
    await control.command('play');
    await playedTo(f, 2000);
    f.playback.checkpoint();
    const saved = (await f.saved())!.positionMs;
    assert(saved >= 2000);
    await f.close();
    speaker.hold();
    f = await nativeHttpFixture({ ...options, restore: true });
    assert(position(f) >= saved, 'the saved position is shown at once');
    const watch = watchPosition(f);
    try {
      await timelineUntil('the second connects', () => speaker.entered > 0);
      await playedTo(f, saved + 500);
      speaker.release();
      await heard(f, 1, 0);
      await playedTo(f, position(f) + 500);
    } finally {
      watch.stop();
    }
  } finally {
    speaker.release();
    await f.close();
    await Deno.remove(directory, { recursive: true });
  }
});

test('a speaker stuck while connecting does not hold back the next title', async () => {
  const speaker = heldSpeaker(1);
  const f = await nativeHttpFixture({
    pcm: timelinePcm(44100 * 3),
    additionalPcm: [timelinePcm(44100 * 6, 2)],
    titles: ['First', 'Second'],
    metadata: true,
    receiverCount: 2,
    receiverSelection: [true, false],
    beforeRecordReply: speaker.beforeRecordReply,
  });
  const watch = watchPosition(f);
  try {
    const control = await timelineControl(f);
    await control.add();
    await control.command('play');
    const second = f.playback.queueView().items[1].id;
    await playedTo(f, 500);
    speaker.hold();
    await join(f, control);
    await timelineUntil('it connects', () => speaker.entered > 0);
    await timelineUntil(
      'the next song plays',
      () => f.playback.playerView().current?.id === second,
    );
    await timelineUntil(
      'the playing speaker shows the next title',
      () =>
        f.receivers[0].sessions[0].parameters.some(({ body }) =>
          new TextDecoder().decode(body).includes('Second')
        ),
      2500,
    );
    assertEquals(speaker.entered, 1, 'the other speaker is still connecting');
  } finally {
    speaker.release();
    watch.stop();
    await f.close();
  }
});
