import { assertEquals, assertRejects } from '@std/assert';
import {
  createEpisodeProgress,
  type EpisodeProgressBody,
} from '../web/src/client/episode-progress.ts';
import type { Episode, PodcastProgress } from '../web/src/protocol/types.ts';
import { playbackClock } from './helpers/local-playback.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

const episode = (
  id = 'a',
  progress: PodcastProgress | null = null,
) => ({ id, durationMs: 1_000_000, progress } as Episode);
const place = (positionMs: number, changedAtMs = 0, isPlayed = false) => ({
  positionMs,
  changedAtMs,
  isPlayed,
});

for (
  const [body, expected] of [
    [{ positionMs: 0 }, 0],
    [{ isPlayed: true }, 0],
    [{ isPlayed: false }, 9000],
  ] as const
) {
  Deno.test(`manual progress ${JSON.stringify(body)} orders after a held save and supersedes old waiting place`, async () => {
    const f = fixture();
    const run = f.start();
    run.playing();
    f.setPosition(5000);
    f.clock.tick(15000);
    const old = f.save();
    f.setPosition(9000);
    f.clock.tick(15000);
    const manual = f.owner.mutate(episode('a', place(1000)), body);
    assertEquals(
      f.calls,
      [],
      'manual writes share the canonical single request lane',
    );
    old.reply({ progress: place(5000, 31000) });
    await settled();
    const action = f.save();
    assertEquals(action.options.body, body);
    action.reply({
      progress: place(
        'positionMs' in body ? 0 : 9000,
        32000,
        'isPlayed' in body && body.isPlayed,
      ),
    });
    await manual;
    // No stale regular position can replay after the manual fact.
    f.clock.tick(15000);
    assertEquals(f.calls, []);
    f.row(episode('a', place(5000, 31000)));
    const prepared = await f.owner.prepare(
      episode(),
      new AbortController().signal,
    );
    assertEquals(prepared.positionMs, expected);
    f.owner.reset();
  });
}

Deno.test('manual progress failure rejects its receipt without interrupting or retrying in a loop', async () => {
  const f = fixture();
  const pending = f.owner.mutate(episode(), { positionMs: 0 });
  const rejected = assertRejects(() => pending, Error, 'Offline');
  f.save().reject(new Error('Offline'));
  await rejected;
  await settled();
  assertEquals(f.calls, []);
  f.owner.reset();
});

Deno.test('manual progress receipt/session and absence are fenced', async () => {
  const f = fixture();
  const pending = f.owner.mutate(episode(), { isPlayed: true });
  const rejected = assertRejects(
    () => pending,
    DOMException,
    'Session changed',
  );
  const held = f.save();
  f.owner.reset();
  held.reply({ progress: place(8000, 100000, true) });
  await rejected;
  f.active(false);
  await assertRejects(
    () => f.owner.mutate(episode(), { isPlayed: false }),
    Error,
    'unavailable',
  );
  f.active(true);
  f.enabled(false);
  await assertRejects(
    () => f.owner.mutate(episode(), { positionMs: 0 }),
    Error,
    'unavailable',
  );
  assertEquals(f.calls, []);
});

function fixture() {
  const f = playbackFixture();
  const clock = playbackClock();
  let enabled = true;
  let active = true;
  let offset = 0;
  let position = 0;
  let reads = 0;
  let row = episode();
  let read = () => Promise.resolve(row);
  const owner = createEpisodeProgress({
    api: f.api,
    clock,
    events: f.events,
    enabled: () => enabled,
    active: () => active,
    clockOffsetMs: () => offset,
    read: (_id, _signal) => {
      reads++;
      return read();
    },
    revalidate: (_id, _signal) => {
      reads++;
      return read();
    },
  });
  function start(id = 'a', at = 0) {
    position = at;
    const run = owner.start(episode(id), at, () => position);
    return {
      ...run,
      seek(value: number) {
        position = value;
        run.seek(value);
      },
    };
  }
  function save(id = 'a') {
    return f.take(`/podcast-episodes/${id}/progress`, 'PUT');
  }
  return {
    ...f,
    clock,
    owner,
    start,
    save,
    get reads() {
      return reads;
    },
    setPosition(value: number) {
      position = value;
    },
    row(value: Episode) {
      row = value;
    },
    read(value: typeof read) {
      read = value;
    },
    enabled(value: boolean) {
      enabled = value;
    },
    active(value: boolean) {
      active = value;
    },
    offset(value: number) {
      offset = value;
    },
  };
}

Deno.test('page return close cycles retain independent pending receipts across two reuses', async () => {
  const f = fixture();
  const closes: Promise<void>[] = [];
  const deliveries: ReturnType<typeof f.save>[] = [];
  const completed: number[] = [];
  for (let cycle = 0; cycle < 3; cycle++) {
    const run = f.start('a', cycle * 1000);
    run.playing();
    f.setPosition((cycle + 1) * 1000);
    const closing = f.owner.close();
    if (cycle) assertEquals(closing === closes[cycle - 1], false);
    closes.push(closing);
    void closing.then(() => completed.push(cycle));
    assertEquals(f.owner.close(), closing);
    const delivery = f.save();
    deliveries.push(delivery);
    assertEquals(delivery.options.body, { positionMs: (cycle + 1) * 1000 });
    assertEquals(delivery.options.keepalive, true);
    // Retired callbacks cannot reopen or add an ordinary write.
    run.pause();
    run.seek(90000);
    run.end();
    assertEquals(f.calls, []);
  }
  for (let cycle = 0; cycle < 3; cycle++) {
    assertEquals(completed, Array.from({ length: cycle }, (_, i) => i));
    deliveries[cycle].reply({
      progress: place((cycle + 1) * 1000, 2000 + cycle),
    });
    await closes[cycle];
    assertEquals(
      f.owner.close(),
      closes[2],
      'old completion cannot replace new close',
    );
    assertEquals(f.calls, []);
  }
  assertEquals(completed, [0, 1, 2]);
  assertEquals(f.api.generation, 0);
  f.owner.reset();
});

for (
  const body of [{ positionMs: 0 }, { isPlayed: true }, {
    isPlayed: false,
  }] as EpisodeProgressBody[]
) {
  Deno.test(`page return manual ${JSON.stringify(body)} gets a new final keepalive join`, async () => {
    const f = fixture();
    const first = f.owner.close();
    await first;
    const manual = f.owner.mutate(episode(), body);
    const normal = f.save();
    const closing = f.owner.close();
    assertEquals(closing === first, false);
    const final = f.save();
    assertEquals(normal.options.body, body);
    assertEquals(normal.options.keepalive, false);
    assertEquals(final.options.body, body);
    assertEquals(final.options.keepalive, true);
    let completed = false;
    void closing.then(() => completed = true);
    normal.reply({
      progress: place(0, 2000, 'isPlayed' in body && body.isPlayed),
    });
    await manual;
    await settled();
    assertEquals(
      completed,
      false,
      'ordinary receipt cannot settle the new final join',
    );
    final.reply({
      progress: place(0, 2001, 'isPlayed' in body && body.isPlayed),
    });
    await closing;
    assertEquals(completed, true);
    assertEquals(f.owner.close(), closing);
    assertEquals(f.calls, []);
    f.owner.reset();
  });
}

Deno.test('page return idle and paused restoration drift emit no new fact or history replay', async () => {
  const f = fixture();
  const old = f.start();
  old.playing();
  f.setPosition(5000);
  const first = f.owner.close();
  f.save().reply({ progress: place(5000, 2000) });
  await first;
  f.setPosition(5050);
  old.pause();
  f.owner.hidden();
  assertEquals(f.owner.close(), first, 'idle return alone does not reopen');
  const restored = f.start('a', 5000);
  f.setPosition(5050);
  restored.pause();
  f.owner.hidden();
  const second = f.owner.close();
  await second;
  assertEquals(
    second === first,
    false,
    'admitting a run reopens even without movement',
  );
  assertEquals(f.calls, []);
  assertEquals(f.reads, 0, 'acknowledged history needs no recovery');
  const idle = f.start('a', 5050);
  idle.playing();
  await f.owner.close();
  assertEquals(f.calls, [], 'resumed but unmoved playback also emits nothing');
  f.owner.reset();
});

for (const outcome of ['resolve', 'reject'] as const) {
  Deno.test(`page return old noncooperative validation ${outcome} cannot clear the replacement operation`, async () => {
    const f = fixture();
    f.start().seek(600000);
    f.save().reject(new Error('Offline'));
    for (let i = 0; i < 20; i++) await settled();
    const reads: ReturnType<typeof Promise.withResolvers<Episode>>[] = [];
    f.read(() => {
      const read = Promise.withResolvers<Episode>();
      reads.push(read);
      return read.promise;
    });
    f.reconnect();
    assertEquals(reads.length, 1);
    await f.owner.close();
    f.start('idle');
    assertEquals(reads.length, 2);
    if (outcome === 'resolve') {
      reads[0].resolve(episode('a', place(2400000, 9000)));
    } else reads[0].reject(new Error('Late abort failure'));
    for (let i = 0; i < 20; i++) await settled();
    assertEquals(f.calls, []);
    f.reconnect();
    assertEquals(
      reads.length,
      2,
      'old finally cannot delete the current operation',
    );
    reads[1].resolve(episode());
    for (let i = 0; i < 20; i++) await settled();
    const retry = f.save();
    assertEquals(retry.options.body, { positionMs: 600000 });
    retry.reply({ progress: place(600000, 2000) });
    for (let i = 0; i < 20; i++) await settled();
    await f.owner.close();
    assertEquals(f.calls, []);
    f.owner.reset();
  });
}

Deno.test('newer fresh progress retires a waiting manual receipt without replaying its write', async () => {
  const f = fixture();
  const busy = f.start('busy');
  busy.seek(1);
  busy.takeover();
  const held = f.save('busy');
  const outcomes: string[] = [];
  const manual = f.owner.mutate(episode(), { positionMs: 0 }).then(
    () => outcomes.push('written'),
    (error) => outcomes.push(error.name),
  );
  f.row(episode('a', place(9000, 100000)));
  const prepared = await f.owner.prepare(
    episode(),
    new AbortController().signal,
  );
  await settled();
  assertEquals(prepared.positionMs, 9000);
  assertEquals(
    outcomes,
    ['AbortError'],
    'a superseded admitted action must settle',
  );
  held.reply({ progress: place(1) });
  await settled();
  assertEquals(f.calls, [], 'superseded manual zero must never replay');
  f.owner.reset();
  await manual;
  assertEquals(outcomes, ['AbortError']);
});

for (const boundary of ['feature', 'session', 'generation'] as const) {
  for (const route of ['drain', 'close'] as const) {
    Deno.test(`manual receipts settle at ${boundary} loss through ${route}`, async () => {
      const f = fixture();
      const outcomes: string[] = [];
      function track(promise: Promise<PodcastProgress>) {
        return promise.then(
          () => outcomes.push('written'),
          (error) => outcomes.push(error.name),
        );
      }
      const first = track(f.owner.mutate(episode('busy'), { isPlayed: true }));
      const held = f.save('busy');
      const waiting = track(f.owner.mutate(episode(), { positionMs: 0 }));
      if (boundary === 'feature') f.enabled(false);
      if (boundary === 'session') f.active(false);
      if (boundary === 'generation') f.api.advanceGeneration();
      if (route === 'close') f.owner.close();
      held.reply({ progress: place(1) });
      await settled();
      await settled();
      assertEquals(outcomes, ['AbortError', 'AbortError']);
      assertEquals(f.calls, [], 'no old-account/feature write can be admitted');
      f.owner.reset();
      await Promise.all([first, waiting]);
      assertEquals(outcomes, ['AbortError', 'AbortError']);
    });
  }
}

Deno.test('coalesced manual receipt rejects while the newest close receipt resolves', async () => {
  const f = fixture();
  const busy = f.start('busy');
  busy.seek(1);
  busy.takeover();
  f.save('busy');
  const first = f.owner.mutate(episode(), { positionMs: 0 });
  const rejected = assertRejects(() => first, DOMException, 'Session changed');
  const last = f.owner.mutate(episode(), { isPlayed: true });
  await rejected;
  f.owner.close();
  assertEquals(f.save('busy').options.keepalive, true);
  const close = f.save();
  assertEquals(close.options.body, { isPlayed: true });
  assertEquals(close.options.keepalive, true);
  close.reply({ progress: place(0, 100000, true) });
  assertEquals(await last, place(0, 100000, true));
  f.owner.reset();
});

Deno.test('new browser selection reads fresh once, resumes private place or zero for none/played', async () => {
  const f = fixture();
  for (
    const [progress, expected] of [
      [null, 0],
      [place(1234), 1234],
      [place(1234, 0, true), 0],
    ] as const
  ) {
    f.row(episode('a', progress));
    const result = await f.owner.prepare(
      episode(),
      new AbortController().signal,
    );
    assertEquals(result.positionMs, expected);
    assertEquals(result.episode.progress, progress);
  }
  assertEquals(f.reads, 3);
  const fresh = episode('a', place(4444));
  assertEquals(
    (await f.owner.prepare(fresh, new AbortController().signal, true))
      .positionMs,
    4444,
  );
  assertEquals(f.reads, 3, 'download readiness already read freshly');
  f.owner.reset();
});

Deno.test('fresh read failure rejects Play without writing a fallback', async () => {
  const f = fixture();
  f.read(() => Promise.reject(new Error('Read failed')));
  await assertRejects(
    () => f.owner.prepare(episode(), new AbortController().signal),
    Error,
    'Read failed',
  );
  assertEquals(f.calls, []);
});

for (const delta of [1, 2, 50]) {
  for (const newer of [false, true]) {
    Deno.test(`idle paused drift ${delta}ms newer=${newer} never creates a lifecycle fact`, async () => {
      const f = fixture();
      const run = f.start();
      run.playing();
      f.setPosition(6056);
      run.pause();
      f.save().reply({ progress: place(6056, 1000) });
      await settled();
      if (newer) f.owner.observe('a', place(62000, 2000));
      f.setPosition(6056 + delta);
      run.pause();
      f.owner.hidden();
      f.owner.close();
      assertEquals(f.calls, []);
      f.owner.reset();
    });
  }
}

for (
  const body of [{ isPlayed: true }, { isPlayed: false }, { positionMs: 0 }]
) {
  Deno.test(`idle manual ${JSON.stringify(body)} cannot admit paused drift`, async () => {
    const f = fixture();
    const run = f.start('a', 10000);
    run.playing();
    run.pause();
    const marking = f.owner.mutate(episode(), body);
    f.save().reply({
      progress: place(0, 1000, 'isPlayed' in body && body.isPlayed),
    });
    await marking;
    f.setPosition(10050);
    f.owner.hidden();
    f.owner.close();
    assertEquals(f.calls, []);
    f.owner.reset();
  });
}

Deno.test('idle restored rounding and paused seek have separate movement permission', async () => {
  const f = fixture();
  const run = f.start('a', 12350);
  f.setPosition(12000);
  f.owner.hidden();
  assertEquals(f.calls, []);
  run.seek(12000);
  f.save().reply({ progress: place(12000, 1000) });
  await settled();
  f.setPosition(12050);
  f.owner.hidden();
  f.owner.close();
  assertEquals(f.calls, []);
  f.owner.reset();
});

Deno.test('movement-only cadence, pause, resume and successful explicit seek', async () => {
  const f = fixture();
  const run = f.start('a', 4000);
  run.playing();
  f.clock.tick(15000);
  assertEquals(f.calls, []);
  f.setPosition(5000);
  f.clock.tick(15000);
  const first = f.save();
  assertEquals(first.options.body, { positionMs: 5000 });
  first.reply({ progress: place(5000, 31000) });
  await settled();
  run.pause();
  assertEquals(f.calls, []);
  f.row(episode('a', place(9000, 99000)));
  run.playing();
  assertEquals(f.reads, 0, 'same-current resume never rereads or relocates');
  run.pause();
  f.clock.tick(30000);
  assertEquals(f.calls, [], 'paused tab cannot overwrite newer server place');
  run.seek(0);
  run.pause();
  assertEquals(f.save().options.body, { positionMs: 0 });
  f.owner.reset();
});

for (const boundary of ['cadence', 'pause', 'takeover', 'hidden', 'close']) {
  Deno.test(`fractional snapshot is integer at ${boundary} and pending resume`, async () => {
    const f = fixture();
    const run = f.start('a', 1000.123);
    run.playing();
    f.setPosition(40123.456);
    if (boundary === 'cadence') f.clock.tick(15000);
    if (boundary === 'pause') run.pause();
    if (boundary === 'takeover') run.takeover();
    if (boundary === 'hidden') f.owner.hidden();
    if (boundary === 'close') f.owner.close();
    const save = f.save();
    assertEquals(save.options.body, { positionMs: 40123 });
    assertEquals(
      save.options.keepalive,
      boundary === 'hidden' || boundary === 'close',
    );
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      40123,
    );
    save.reply({ progress: place(40123, 16000) });
    await settled();
    f.owner.reset();
  });
}

for (const baseline of ['initial', 'resumed', 'manual']) {
  Deno.test(`fractional ${baseline} baseline ignores sub-ms drift but saves movement and same-ms seek`, async () => {
    const f = fixture();
    const run = f.start('a', 4000.123);
    if (baseline === 'resumed') {
      run.playing();
      run.pause();
      f.setPosition(4000.234);
      run.playing();
    }
    if (baseline === 'manual') {
      f.setPosition(4000.234);
      const marking = f.owner.mutate(episode(), { isPlayed: false });
      const mark = f.save();
      assertEquals(mark.options.body, { isPlayed: false });
      mark.reply({ progress: place(0, 1000) });
      await marking;
      await settled();
    }
    f.row(episode('a', place(9000, 99000)));
    f.setPosition(4000.999);
    run.pause();
    f.owner.hidden();
    assertEquals(f.calls, []);
    f.owner.close();
    assertEquals(f.calls, []);
    // A fresh occurrence lets subsequent movement/seek use the same baseline.
    const next = f.start('a', 4000.999);
    next.playing();
    f.setPosition(4001.123);
    next.pause();
    const moved = f.save();
    assertEquals(moved.options.body, { positionMs: 4001 });
    moved.reply({ progress: place(4001, 16000) });
    await settled();
    next.seek(4001.789);
    next.pause();
    assertEquals(f.save().options.body, { positionMs: 4001 });
    f.owner.reset();
  });
}

Deno.test('fractional negative browser snapshot is clamped to zero', () => {
  const f = fixture();
  const run = f.start('a', 1000);
  run.playing();
  f.setPosition(-0.456);
  run.pause();
  assertEquals(f.save().options.body, { positionMs: 0 });
  f.owner.reset();
});

Deno.test('failed movement waits for freshness while moved current playback saves normally', async () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  f.setPosition(1200);
  f.clock.tick(15000);
  f.save().reject(new Error('Offline'));
  await settled();
  assertEquals(f.calls, []);
  f.clock.tick(15000);
  assertEquals(f.calls, [], 'same-position failure is not fresh movement');
  f.setPosition(2400);
  f.clock.tick(15000);
  assertEquals(f.save().options.body, { positionMs: 2400 });
  f.owner.reset();
});

Deno.test('reconnect revalidates retained outgoing and terminal facts without a timer retry storm', async () => {
  const f = fixture();
  const a = f.start();
  a.seek(2000);
  a.takeover();
  f.save().reject(new Error('Offline'));
  await settled();
  const b = f.start('b');
  b.end();
  f.save('b').reject(new Error('Offline'));
  await settled();
  assertEquals(f.calls, []);
  const c = f.start('c');
  c.playing();
  f.clock.tick(15000);
  assertEquals(f.calls, [], 'regular checkpoint never retries left episodes');
  f.reconnect();
  await settled();
  assertEquals(f.reads, 2);
  const retry = f.save();
  assertEquals(retry.options.body, { positionMs: 2000 });
  retry.reply({ progress: place(2000) });
  await settled();
  assertEquals(f.save('b').options.body, { isPlayed: true });
  f.owner.reset();
});

Deno.test('a seek followed by playback saves actual later movement, not the seek target', async () => {
  const f = fixture();
  const run = f.start();
  run.seek(1000);
  const sought = f.save();
  assertEquals(sought.options.body, { positionMs: 1000 });
  sought.reply({ progress: place(1000, 1000) });
  await settled();
  run.playing();
  f.setPosition(8000);
  f.clock.tick(15000);
  assertEquals(f.save().options.body, { positionMs: 8000 });
  f.owner.reset();
});

Deno.test('resume adopts its actual stream baseline without treating restoration rounding as movement', () => {
  const f = fixture();
  const run = f.start('a', 12350);
  run.playing();
  run.pause();
  f.setPosition(12000);
  run.playing();
  run.pause();
  assertEquals(f.calls, []);
  f.setPosition(12500);
  run.playing();
  f.setPosition(13000);
  run.pause();
  assertEquals(f.save().options.body, { positionMs: 13000 });
  f.owner.reset();
});

Deno.test('lane coalesces each episode, keeps oldest waiting order and outgoing final saves', async () => {
  const f = fixture();
  const a = f.start();
  a.playing();
  f.setPosition(1000);
  f.clock.tick(15000);
  const held = f.save();
  f.setPosition(2000);
  a.takeover();
  const b = f.start('b');
  b.playing();
  f.setPosition(3000);
  b.takeover();
  const laterA = f.start('a', 2000);
  laterA.playing();
  f.setPosition(4000);
  laterA.takeover();
  assertEquals(f.calls, []);
  held.reply({ progress: place(1000, 16000) });
  await settled();
  const next = f.save('a');
  assertEquals(next.options.body, { positionMs: 4000 });
  next.reply({ progress: place(4000, 16001) });
  await settled();
  assertEquals(f.save('b').options.body, { positionMs: 3000 });
  f.owner.reset();
});

Deno.test('held saves keep only the latest waiting position and count captured movement immediately', async () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  f.setPosition(1000);
  f.clock.tick(15000);
  const held = f.save();
  for (const position of [2000, 3000, 4000]) {
    f.setPosition(position);
    f.clock.tick(15000);
  }
  run.pause();
  assertEquals(f.calls, []);
  held.reply({ progress: place(1000, 16000) });
  await settled();
  const final = f.save();
  assertEquals(final.options.body, { positionMs: 4000 });
  final.reply({ progress: place(4000, 61000) });
  await settled();
  run.pause();
  f.clock.tick(30000);
  assertEquals(f.calls, []);
  f.owner.reset();
});

Deno.test('a held fresh read resolves against the latest captured browser fact, not its admission snapshot', async () => {
  const f = fixture();
  const late = Promise.withResolvers<Episode>();
  f.read(() => late.promise);
  const reading = f.owner.prepare(episode(), new AbortController().signal);
  const run = f.start();
  run.seek(1234);
  run.takeover();
  late.resolve(episode('a', place(100, 999)));
  assertEquals((await reading).positionMs, 1234);
  f.owner.reset();
});

Deno.test('pending near-end position resumes at zero just like its eventual played server receipt', async () => {
  const f = fixture();
  const run = f.start();
  run.seek(990000);
  run.takeover();
  assertEquals(f.save().options.body, { positionMs: 990000 });
  assertEquals(
    (await f.owner.prepare(episode(), new AbortController().signal)).positionMs,
    0,
  );
  f.owner.reset();
});

for (const isPlayed of [true, false]) {
  Deno.test(`progress fact explicit near-end mark ${isPlayed} preserves intent before and after ACK`, async () => {
    const f = fixture();
    const marking = f.owner.mutate(episode('a', place(990000)), { isPlayed });
    const held = f.save();
    assertEquals(held.options.body, { isPlayed });
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      isPlayed ? 0 : 990000,
      'an explicit flag is not near-end prediction',
    );
    held.reply({ progress: place(995123, 2000, isPlayed) });
    await marking;
    f.row(episode('a', place(995123, 2000, isPlayed)));
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      isPlayed ? 0 : 995123,
      'the exact receipt position and flag are authoritative',
    );
    f.owner.reset();
  });

  Deno.test(`progress fact own position ACK ${isPlayed} replaces near-end prediction`, async () => {
    const f = fixture();
    const run = f.start();
    run.playing();
    f.setPosition(990000);
    run.pause();
    const held = f.save();
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      0,
      'unacknowledged position still predicts completion',
    );
    held.reply({ progress: place(995123, 2000, isPlayed) });
    await settled();
    f.row(episode('a', place(995123, 2000, isPlayed)));
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      isPlayed ? 0 : 995123,
    );
    f.owner.reset();
  });
}

for (const acknowledged of [true, false]) {
  Deno.test(`progress fact newer position replaces mark authority, acknowledged=${acknowledged}`, async () => {
    const f = fixture();
    const marking = f.owner.mutate(episode('a', place(990000)), {
      isPlayed: false,
    });
    const held = f.save();
    if (acknowledged) {
      held.reply({ progress: place(995123, 2000) });
      await marking;
      await settled();
    }
    const run = f.start();
    run.playing();
    f.setPosition(980000);
    run.pause();
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      0,
      'new movement starts unacknowledged even after an explicit mark',
    );
    if (!acknowledged) {
      held.reply({ progress: place(995123, 2000) });
      await marking;
      await settled();
    }
    const next = f.save();
    assertEquals(next.options.body, { positionMs: 980000 });
    f.row(episode('a', place(995123, 2000)));
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      0,
      'an older own ACK advances the floor without confirming newer movement',
    );
    next.reply({ progress: place(981234, 2001) });
    await settled();
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      981234,
      'only the current fact receipt supplies authority',
    );
    f.owner.reset();
  });
}

for (const [actual, expected] of [[4000.789, 4000], [-0.456, 0]]) {
  Deno.test(`progress fact successful seek immediately checkpoints actual ${actual}, not request`, async () => {
    const f = fixture();
    let position = 4000;
    const run = f.owner.start(episode(), position, () => position);
    run.playing();
    position = actual;
    run.seek(990000);
    const held = f.save();
    assertEquals(held.options.body, { positionMs: expected });
    held.reply({ progress: place(expected, 1000) });
    await settled();
    run.pause();
    f.owner.hidden();
    assertEquals(f.calls, [], 'pause/lifecycle cannot duplicate the seek');
    f.owner.reset();
  });
}

Deno.test('progress fact repeated successful seeks coalesce immediately and preserve later movement', async () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  run.seek(1000);
  const first = f.save();
  assertEquals(first.options.body, { positionMs: 1000 });
  for (const position of [2000, 3000, 4000]) run.seek(position);
  assertEquals(f.calls, [], 'held PUT admits no intermediate seek requests');
  first.reply({ progress: place(1000, 1000) });
  await settled();
  const last = f.save();
  assertEquals(last.options.body, { positionMs: 4000 });
  last.reply({ progress: place(4000, 1001) });
  await settled();
  run.pause();
  assertEquals(f.calls, [], 'paused seek has already been captured');
  run.seek(5000);
  const paused = f.save();
  assertEquals(paused.options.body, { positionMs: 5000 });
  paused.reply({ progress: place(5000, 1002) });
  await settled();
  run.pause();
  assertEquals(f.calls, [], 'paused seek produces only one write');
  run.playing();
  f.setPosition(6000);
  f.clock.tick(15000);
  assertEquals(f.save().options.body, { positionMs: 6000 });
  f.owner.reset();
});

Deno.test('unknown natural end is protected from old callbacks but a later run supersedes it', async () => {
  const f = fixture();
  const busy = f.start('busy');
  busy.playing();
  f.setPosition(1);
  busy.takeover();
  const held = f.save('busy');
  const run = f.owner.start({ ...episode(), durationMs: null }, 0, () => 5000);
  run.end();
  run.pause();
  run.seek(7000);
  held.reply({ progress: place(1) });
  await settled();
  const end = f.save();
  assertEquals(end.options.body, { isPlayed: true });
  end.reply({ progress: place(0, 2000, true) });
  await settled();
  assertEquals(
    (await f.owner.prepare(episode(), new AbortController().signal)).positionMs,
    0,
  );
  const later = f.start();
  later.seek(600);
  later.pause();
  assertEquals(f.save().options.body, { positionMs: 600 });
  f.owner.reset();
});

Deno.test('new run can replace a waiting terminal fact before it is dispatched', async () => {
  const f = fixture();
  const busy = f.start('busy');
  busy.seek(1);
  busy.pause();
  const held = f.save('busy');
  f.start().end();
  const later = f.start();
  later.seek(42);
  later.pause();
  held.reply({ progress: place(1) });
  await settled();
  assertEquals(f.save().options.body, { positionMs: 42 });
  f.owner.reset();
});

for (const state of ['inflight', 'waiting'] as const) {
  Deno.test(`fresh older read cannot beat ${state} browser facts`, async () => {
    const f = fixture();
    if (state === 'waiting') {
      const busy = f.start('busy');
      busy.seek(1);
      busy.takeover();
      f.save('busy');
    }
    const run = f.start();
    run.seek(6000);
    run.takeover();
    f.row(episode('a', place(1000, 999)));
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      6000,
    );
    assertEquals(f.reads, 1);
    f.owner.reset();
  });
}

Deno.test('newer server read retires obsolete waiting facts in server clock time', async () => {
  const f = fixture();
  f.offset(100000);
  const busy = f.start('busy');
  busy.seek(1);
  busy.takeover();
  const held = f.save('busy');
  const a = f.start();
  a.seek(6000);
  a.takeover();
  f.row(episode('a', place(9000, 101001)));
  assertEquals(
    (await f.owner.prepare(episode(), new AbortController().signal)).positionMs,
    9000,
  );
  held.reply({ progress: place(1) });
  await settled();
  assertEquals(f.calls, [], 'superseded waiting place must not replay');
  f.owner.reset();
});

Deno.test('older own ack advances newer fact timestamp floor without replacing its place or run', async () => {
  const f = fixture();
  const old = f.start();
  old.seek(1000);
  old.takeover();
  const held = f.save();
  const current = f.start();
  current.seek(9000);
  current.pause();
  held.reply({ progress: place(1000, 5000) });
  await settled();
  const latest = f.save();
  assertEquals(latest.options.body, { positionMs: 9000 });
  f.row(episode('a', place(1000, 5000)));
  assertEquals(
    (await f.owner.prepare(episode(), new AbortController().signal)).positionMs,
    9000,
  );
  latest.reply({ progress: place(9000, 5001) });
  await settled();
  f.owner.reset();
});

Deno.test('hidden sends all waiting episodes with keepalive once; close repeats only the ordinary request', () => {
  const f = fixture();
  const a = f.start();
  a.seek(1000);
  a.takeover();
  const held = f.save();
  const b = f.start('b');
  b.seek(2000);
  b.takeover();
  const c = f.start('c');
  c.seek(3000);
  f.owner.hidden();
  const waitingB = f.save('b');
  const waitingC = f.save('c');
  assertEquals(f.calls, []);
  f.owner.close();
  assertEquals(
    f.save().options.keepalive,
    true,
    'inflight normal A needs final delivery',
  );
  assertEquals(waitingB.options.keepalive, true);
  assertEquals(waitingC.options.keepalive, true);
  assertEquals(waitingC.options.body, { positionMs: 3000 });
  f.owner.hidden();
  f.owner.close();
  assertEquals(f.calls, [], 'captured pending movement is already saved');
  assertEquals(held.options.signal?.aborted, false);
  f.owner.reset();
});

Deno.test('hidden then page close without new movement does not duplicate a submitted fact', () => {
  const f = fixture();
  f.start().playing();
  f.setPosition(2000);
  f.owner.hidden();
  assertEquals(f.save().options.keepalive, true);
  f.owner.close();
  assertEquals(f.calls, []);
  f.owner.reset();
});

Deno.test('close retires the occurrence so a late takeover cannot enqueue behind the close flush', () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  f.setPosition(2000);
  f.owner.close();
  assertEquals(f.save().options.body, { positionMs: 2000 });
  f.setPosition(2001);
  run.takeover();
  assertEquals(f.calls, []);
  f.owner.reset();
});

Deno.test('sign-out aborts reads and inflight saves and drops queued old-account facts', async () => {
  const f = fixture();
  const late = Promise.withResolvers<Episode>();
  f.read(() => late.promise);
  const reading = f.owner.prepare(episode(), new AbortController().signal);
  const a = f.start();
  a.seek(1);
  a.takeover();
  const held = f.save();
  const b = f.start('b');
  b.seek(2);
  b.takeover();
  f.api.advanceGeneration();
  f.active(false);
  f.owner.reset();
  assertEquals(held.options.signal?.aborted, true);
  held.reply({ progress: place(1) });
  late.resolve(episode('a', place(7000)));
  await assertRejects(() => reading, DOMException, 'Session changed');
  await settled();
  f.active(true);
  const next = f.start('new');
  next.seek(3);
  next.takeover();
  assertEquals(f.save('new').options.body, { positionMs: 3 });
  assertEquals(f.calls, []);
  f.owner.reset();
});

Deno.test('feature absence preserves part A with no reads, cadence or writes', async () => {
  const f = fixture();
  f.enabled(false);
  assertEquals(
    (await f.owner.prepare(
      episode('a', place(5000)),
      new AbortController().signal,
    ))
      .positionMs,
    0,
  );
  const run = f.start();
  run.playing();
  f.setPosition(3000);
  f.clock.tick(30000);
  run.seek(4000);
  run.pause();
  run.takeover();
  run.end();
  f.owner.hidden();
  f.owner.close();
  assertEquals(f.reads, 0);
  assertEquals(f.calls, []);
  f.owner.reset();
});

for (const order of ['normal-first', 'keepalive-first']) {
  for (const failure of ['none', 'normal', 'keepalive']) {
    Deno.test(`close joins overlapping attempts ${order} failure=${failure}`, async () => {
      const f = fixture();
      const outcomes: string[] = [];
      const marking = f.owner.mutate(episode(), { positionMs: 7000 }).then(
        () => outcomes.push('written'),
        (error) => outcomes.push(error.message),
      );
      const normal = f.save();
      let joined = false;
      const closing = f.owner.close();
      assertEquals(
        typeof (closing as unknown as Promise<void>)?.then,
        'function',
      );
      assertEquals(f.owner.close(), closing, 'close caches its completion');
      const keepalive = f.save();
      assertEquals(keepalive.options.keepalive, true);
      const join = Promise.resolve(closing).then(() => joined = true);
      const attempts = order === 'normal-first'
        ? [['normal', normal], ['keepalive', keepalive]] as const
        : [['keepalive', keepalive], ['normal', normal]] as const;
      for (const [kind, attempt] of attempts) {
        if (kind === failure) attempt.reject(new Error(`${kind} failed`));
        else attempt.reply({ progress: place(7000, 5000) });
        await settled();
        if (kind === 'keepalive') {
          await closing;
          await join;
          assertEquals(
            joined,
            true,
            'close never waits for obsolete ordinary request',
          );
        }
      }
      await join;
      await marking;
      assertEquals(
        outcomes,
        ['written'],
        'one successful attempt settles once',
      );
      f.reconnect();
      assertEquals(
        f.reads,
        0,
        'a late failure cannot downgrade an acknowledged fact',
      );
      assertEquals(f.calls, []);
      f.owner.reset();
    });
  }
}

Deno.test('close excludes a submitted fact with distinguishable competing evidence', async () => {
  const f = fixture();
  const run = f.start();
  run.seek(7000);
  const held = f.save();
  f.owner.observe('a', place(24000, 5000));
  const closing = f.owner.close();
  assertEquals(f.calls, [], 'known competing row prohibits keepalive replay');
  held.reply({ progress: place(7000, 4000) });
  await closing;
  await settled();
  f.row(episode('a', place(24000, 5000)));
  assertEquals(
    (await f.owner.prepare(episode(), new AbortController().signal)).positionMs,
    24000,
    'older ACK cannot erase the known later competitor',
  );
  f.owner.reset();
});

Deno.test('close joins an existing hidden keepalive and reset fences both attempts', async () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  f.setPosition(7000);
  f.owner.hidden();
  const hidden = f.save();
  let joined = false;
  const closing = Promise.resolve(f.owner.close()).then(() => joined = true);
  await settled();
  assertEquals(joined, false);
  assertEquals(f.calls, []);
  hidden.reply({ progress: place(7000, 5000) });
  await closing;
  f.owner.reset();
  const marking = f.owner.mutate(episode(), { isPlayed: true });
  const rejected = assertRejects(
    () => marking,
    DOMException,
    'Session changed',
  );
  const normal = f.save();
  const nextClose = f.owner.close();
  const final = f.save();
  f.owner.reset();
  assertEquals(normal.options.signal?.aborted, true);
  assertEquals(final.options.signal?.aborted, true);
  normal.reply({ progress: place(7000, 6000, true) });
  final.reject(new Error('old failure'));
  await nextClose;
  await rejected;
  assertEquals(f.calls, []);
});

Deno.test('overlap keeps the newest canonical receipt when an older response arrives last', async () => {
  const f = fixture();
  const marking = f.owner.mutate(episode(), { isPlayed: false });
  const normal = f.save();
  const closing = f.owner.close();
  const final = f.save();
  final.reply({ progress: place(9000, 6000) });
  await closing;
  assertEquals(await marking, place(9000, 6000));
  normal.reply({ progress: place(8000, 5000) });
  await settled();
  f.row(episode('a', place(9000, 6000)));
  assertEquals(
    (await f.owner.prepare(episode(), new AbortController().signal)).positionMs,
    9000,
  );
  f.owner.reset();
});

Deno.test('reset removes old attempt compatibility before new session observations', async () => {
  const f = fixture();
  f.start().seek(7000);
  const old = f.save();
  f.owner.reset();
  const busy = f.start('busy');
  busy.seek(1);
  busy.takeover();
  const held = f.save('busy');
  const outcomes: string[] = [];
  const marking = f.owner.mutate(episode(), { positionMs: 0 }).then(
    () => outcomes.push('written'),
    (error) => outcomes.push(error.name),
  );
  f.owner.observe('a', place(7000, 5000));
  await settled();
  assertEquals(outcomes, ['AbortError']);
  await marking;
  old.reply({ progress: place(7000, 5000) });
  held.reply({ progress: place(1) });
  await settled();
  assertEquals(
    f.calls,
    [],
    'old session attempts cannot defer a real competitor',
  );
  f.owner.reset();
});

Deno.test('close sends only the latest same-episode unacknowledged fact', async () => {
  const f = fixture();
  const run = f.start();
  run.seek(7000);
  const old = f.save();
  run.seek(9000);
  const closing = f.owner.close();
  const latest = f.save();
  assertEquals(latest.options.body, { positionMs: 9000 });
  assertEquals(latest.options.keepalive, true);
  assertEquals(f.calls, []);
  latest.reply({ progress: place(9000, 6000) });
  await closing;
  old.reject(new Error('obsolete normal failed'));
  await settled();
  assertEquals(f.calls, []);
  f.owner.reset();
});

Deno.test('both delivery failures settle a manual receipt only after its final attempt', async () => {
  const f = fixture();
  const outcomes: string[] = [];
  const marking = f.owner.mutate(episode(), { positionMs: 7000 }).then(
    () => outcomes.push('written'),
    (error) => outcomes.push(error.message),
  );
  const normal = f.save();
  const closing = f.owner.close();
  const final = f.save();
  normal.reject(new Error('normal failed'));
  await settled();
  assertEquals(outcomes, [], 'pending keepalive still owns a possible receipt');
  final.reject(new Error('keepalive failed'));
  await closing;
  await marking;
  assertEquals(outcomes, ['keepalive failed']);
  assertEquals(f.owner.close(), closing);
  assertEquals(f.calls, []);
  f.owner.reset();
});

Deno.test('a newer place ends the earlier unanswered request before it is sent', async () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  f.setPosition(7000);
  f.owner.hidden();
  const old = f.save();
  assertEquals(old.options.keepalive, true);
  const order: string[] = [];
  old.options.signal?.addEventListener('abort', () => {
    order.push(`ended before ${f.calls.length} newer`);
    old.reject(old.options.signal?.reason);
  });
  f.setPosition(9000);
  const closing = f.owner.close();
  const latest = f.save();
  assertEquals(order, ['ended before 0 newer']);
  assertEquals(latest.options.body, { positionMs: 9000 });
  assertEquals(latest.options.signal?.aborted, false);
  await settled();
  f.reconnect();
  await settled();
  assertEquals(f.reads, 0, 'a replaced place has not failed');
  latest.reply({ progress: place(9000, 6000) });
  await closing;
  await settled();
  assertEquals(f.calls, [], 'a replaced place is never sent again');
  f.row(episode('a', place(9000, 6000)));
  assertEquals(
    (await f.owner.prepare(episode(), new AbortController().signal)).positionMs,
    9000,
  );
  f.owner.reset();
});

Deno.test('a replaced place which the server had already stored does not hide the newer one', async () => {
  for (const seen of ['before', 'after'] as const) {
    const f = fixture();
    const run = f.start();
    run.seek(7000);
    const old = f.save();
    old.options.signal?.addEventListener(
      'abort',
      () => old.reject(old.options.signal?.reason),
    );
    run.seek(9000);
    if (seen === 'before') f.owner.observe('a', place(7000, 5000));
    const closing = f.owner.close();
    const latest = f.save();
    await settled();
    if (seen === 'after') f.owner.observe('a', place(7000, 5000));
    latest.reply({ progress: place(9000, 6000) });
    await closing;
    f.row(episode('a', place(9000, 6000)));
    assertEquals(
      (await f.owner.prepare(episode(), new AbortController().signal))
        .positionMs,
      9000,
      seen,
    );
    assertEquals(f.calls, []);
    f.owner.reset();
  }
});

Deno.test('a manual place which a newer one replaces settles as cancelled', async () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  const outcomes: string[] = [];
  const manual = f.owner.mutate(episode(), { positionMs: 0 }).then(
    () => outcomes.push('written'),
    (error) => outcomes.push(error.name),
  );
  const old = f.save();
  old.options.signal?.addEventListener(
    'abort',
    () => old.reject(old.options.signal?.reason),
  );
  f.setPosition(3000);
  const closing = f.owner.close();
  f.save().reply({ progress: place(3000, 6000) });
  await closing;
  await manual;
  assertEquals(outcomes, ['AbortError']);
  f.owner.reset();
});

Deno.test('only a newer place of the same episode ends an earlier request', () => {
  const f = fixture();
  const a = f.start();
  a.seek(7000);
  a.takeover();
  const held = f.save();
  f.start('b').seek(2000);
  // The server keeps the place under a mark, so both have to arrive.
  const marking = f.owner.mutate(episode(), { isPlayed: false });
  marking.catch(() => {});
  f.owner.close();
  assertEquals(f.save().options.body, { isPlayed: false });
  assertEquals(f.save('b').options.body, { positionMs: 2000 });
  assertEquals(held.options.signal?.aborted, false);
  f.owner.reset();
  assertEquals(held.options.signal?.aborted, true);
});

Deno.test('an earlier mark is never ended by a newer place', () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  const marking = f.owner.mutate(episode(), { isPlayed: true });
  marking.catch(() => {});
  const mark = f.save();
  f.setPosition(9000);
  f.owner.close();
  assertEquals(f.save().options.body, { positionMs: 9000 });
  assertEquals(mark.options.signal?.aborted, false);
  f.owner.reset();
});

Deno.test('hidden again while the first save is unanswered sends the newest place at once', async () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  f.setPosition(7000);
  f.owner.hidden();
  const first = f.save();
  f.setPosition(9000);
  f.owner.hidden();
  const second = f.save();
  assertEquals(second.options.body, { positionMs: 9000 });
  assertEquals(second.options.keepalive, true);
  assertEquals(first.options.signal?.aborted, true);
  f.owner.hidden();
  const closing = f.owner.close();
  assertEquals(f.calls, [], 'the same place is not sent twice');
  second.reply({ progress: place(9000, 6000) });
  await closing;
  f.owner.reset();
});

Deno.test('hidden while an ordinary save is unanswered sends only a newer place', () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  f.setPosition(7000);
  f.clock.tick(15000);
  const ordinary = f.save();
  f.owner.hidden();
  assertEquals(f.calls, [], 'a hidden page still waits for its own request');
  f.setPosition(9000);
  f.owner.hidden();
  assertEquals(f.save().options.body, { positionMs: 9000 });
  assertEquals(ordinary.options.signal?.aborted, true);
  f.owner.reset();
});

for (const answered of [false, true]) {
  Deno.test(`a page which returns and plays on is left again like the first time, answered=${answered}`, async () => {
    const f = fixture();
    f.start().playing();
    f.setPosition(7000);
    f.owner.hidden();
    const first = f.save();
    const left = f.owner.close();
    if (answered) {
      first.reply({ progress: place(7000, 5000) });
      await left;
    }
    f.owner.hidden();
    f.owner.close();
    assertEquals(f.calls, [], 'an idle page which returned sends nothing');
    f.start('a', 7000).playing();
    f.setPosition(9000);
    let joined = false;
    const closing = f.owner.close().then(() => joined = true);
    const second = f.save();
    assertEquals(second.options.body, { positionMs: 9000 });
    assertEquals(second.options.keepalive, true);
    assertEquals(first.options.signal?.aborted, !answered);
    await settled();
    assertEquals(joined, false, 'closing waits for the newest place');
    second.reply({ progress: place(9000, 6000) });
    await closing;
    assertEquals(f.calls, []);
    f.owner.reset();
  });
}

Deno.test('a failed place recovers after the page returned and is used again', async () => {
  const f = fixture();
  f.start().playing();
  f.setPosition(7000);
  const left = f.owner.close();
  f.save().reply({ progress: place(7000, 5000) });
  await left;
  const run = f.start('a', 7000);
  run.playing();
  f.setPosition(9000);
  run.pause();
  f.save().reject(new Error('Offline'));
  await settled();
  await settled();
  f.reconnect();
  await settled();
  await settled();
  assertEquals(f.save().options.body, { positionMs: 9000 });
  f.owner.reset();
});

Deno.test('after a hidden save a mark still waits for its answer', async () => {
  const f = fixture();
  const run = f.start();
  run.playing();
  f.setPosition(7000);
  f.clock.tick(15000);
  const old = f.save();
  old.options.signal?.addEventListener(
    'abort',
    () => old.reject(old.options.signal?.reason),
  );
  f.setPosition(9000);
  f.owner.hidden();
  const latest = f.save();
  const marking = f.owner.mutate(episode(), { isPlayed: true });
  await settled();
  assertEquals(f.calls, []);
  latest.reply({ progress: place(9000, 6000) });
  await settled();
  await settled();
  f.save().reply({ progress: place(9000, 7000, true) });
  await marking;
  f.owner.reset();
});

Deno.test('a place sought during a start is saved once, by leaving or by playing', async () => {
  for (const hidden of [true, false]) {
    const f = fixture();
    const run = f.start();
    f.setPosition(9000);
    run.sought();
    assertEquals(f.calls, []);
    if (hidden) f.owner.hidden();
    run.playing();
    const save = f.save();
    assertEquals(save.options.body, { positionMs: 9000 });
    assertEquals(!!save.options.keepalive, hidden);
    save.reply({ progress: place(9000, 6000) });
    await settled();
    f.clock.tick(15000);
    assertEquals(f.calls, []);
    f.owner.reset();
  }
});
