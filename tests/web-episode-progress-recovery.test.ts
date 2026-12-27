import { assert, assertEquals, assertRejects } from '@std/assert';
import { createEpisodeProgress } from '../web/src/client/episode-progress.ts';
import { createPodcasts } from '../web/src/client/podcasts.ts';
import type {
  Episode,
  Me,
  PodcastProgress,
  Server,
} from '../web/src/protocol/types.ts';
import { playbackClock } from './helpers/local-playback.ts';
import { playbackFixture } from './helpers/web-playback.ts';

const place = (positionMs: number, changedAtMs = 0, isPlayed = false) => ({
  positionMs,
  changedAtMs,
  isPlayed,
});
const row = (id = 'a', progress: PodcastProgress | null = null) =>
  ({
    id,
    podcastId: 'show',
    title: id,
    durationMs: 3_600_000,
    progress,
  }) as Episode;
const point = (id = 'a') => `/podcast-episodes/${id}`;
const page = '/podcasts/show/episodes?offset=0';
// Join the complete read/publication/drain chain, not an arbitrary time delay.
async function settle() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function fixture() {
  const f = playbackFixture();
  const clock = playbackClock();
  let active = true;
  let enabled = true;
  let offset = 0;
  const observations: [string, PodcastProgress | null][] = [];
  const podcasts = createPodcasts({
    ...f,
    account: () => active ? { id: 'person' } as Me : null,
    server: () =>
      ({ api: { features: enabled ? ['podcast-progress'] : [] } }) as Server,
    onProgress(id, progress) {
      observations.push([id, progress]);
      owner.observe(id, progress);
    },
  });
  const owner = createEpisodeProgress({
    api: f.api,
    events: f.events,
    clock,
    active: () => active,
    enabled: () => enabled,
    clockOffsetMs: () => offset,
    read: podcasts.episode,
    revalidate: podcasts.revalidateEpisode,
    publish: podcasts.publishProgress,
  });
  function capture(id = 'a', position = 600000) {
    let value = 0;
    const run = owner.start(row(id), 0, () => value);
    value = position;
    run.pause();
    return {
      run,
      move(position: number) {
        value = position;
      },
    };
  }
  function save(id = 'a') {
    return f.take(`${point(id)}/progress`, 'PUT');
  }
  async function fail(id = 'a', position = 600000) {
    const current = capture(id, position);
    save(id).reject(new Error('Offline'));
    await settle();
    return current;
  }
  function change(ids: string[] | '*' = ['a']) {
    f.change({ 'podcast-progress': { ids, aspects: [] } });
  }
  async function channel(rows = [row()]) {
    const view = podcasts.openChannel('show');
    f.take('/podcasts/show').reply({ podcast: { id: 'show' } });
    f.take(page).reply({ episodes: rows, offset: 0, total: rows.length });
    await settle();
    return view;
  }
  function reset() {
    owner.reset();
    podcasts.reset();
  }
  return {
    ...f,
    clock,
    podcasts,
    owner,
    observations,
    capture,
    save,
    fail,
    change,
    channel,
    reset,
    offset(value: number) {
      offset = value;
    },
    active(value: boolean) {
      active = value;
    },
    enabled(value: boolean) {
      enabled = value;
    },
  };
}

for (const trigger of ['close', 'reconnect', 'event'] as const) {
  Deno.test(`failed 600000 cannot overwrite server 2400000 through ${trigger}`, async () => {
    const f = fixture();
    const current = await f.fail();
    const newer = place(2400000, 2000);
    if (trigger === 'close') {
      f.owner.close();
      assertEquals(f.calls, [], 'close cannot promote uncertain history');
    } else {
      if (trigger === 'reconnect') f.reconnect();
      else f.change();
      f.take(point()).reply({ episode: row('a', newer) });
      await settle();
      current.run.playing();
      f.clock.tick(30000);
      current.run.pause();
      f.owner.close();
      assertEquals(f.calls, []);
    }
    const fresh = f.podcasts.episode('a', new AbortController().signal);
    f.take(point()).reply({ episode: row('a', newer) });
    assertEquals((await fresh).progress, newer);
    f.reset();
  });
}

Deno.test('reconnect reads before serial retry, retaining the original body and floor', async () => {
  const f = fixture();
  f.offset(100000);
  await f.fail();
  const busy = f.capture('busy', 10);
  const held = f.save('busy');
  f.reconnect();
  const read = f.take(point());
  assertEquals(f.calls, []);
  // Equal is not newer, even with a nonzero server clock offset.
  read.reply({ episode: row('a', place(50, 101000)) });
  await settle();
  assertEquals(f.calls, []);
  held.reply({ progress: place(10, 101001) });
  await settle();
  const retry = f.save();
  assertEquals(retry.options.body, { positionMs: 600000 });
  retry.reply({ progress: place(600000, 101002) });
  await settle();
  busy.run.pause();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

for (const isPlayed of [true, false]) {
  for (const newer of [true, false]) {
    Deno.test(`failed mark ${isPlayed}, newer=${newer} waits for reconnect knowledge`, async () => {
      const f = fixture();
      const mark = f.owner.mutate(row(), { isPlayed });
      const rejection = assertRejects(() => mark, Error, 'Offline');
      f.save().reject(new Error('Offline'));
      await rejection;
      await settle();
      f.reconnect();
      f.take(point()).reply({
        episode: row('a', place(2400000, newer ? 2000 : 1000, !isPlayed)),
      });
      await settle();
      if (!newer) {
        const retry = f.save();
        assertEquals(retry.options.body, { isPlayed });
        retry.reply({ progress: place(600000, 2001, isPlayed) });
        await settle();
      }
      f.owner.close();
      assertEquals(f.calls, []);
      f.reset();
    });
  }
  Deno.test(`close does not retry failed manual mark ${isPlayed}`, async () => {
    const f = fixture();
    const marking = f.owner.mutate(row(), { isPlayed }).catch(() => {});
    f.save().reject(new Error('Offline'));
    await marking;
    await settle();
    f.owner.close();
    assertEquals(f.calls, []);
    f.reset();
  });
}

Deno.test('two failed episodes validate independently and keep unrelated waiting movement', async () => {
  const f = fixture();
  await f.fail();
  await f.fail('b', 700000);
  f.capture('busy', 1);
  const held = f.save('busy');
  f.capture('waiting', 2);
  f.reconnect();
  f.take(point()).reply({ episode: row('a', place(2400000, 2000)) });
  f.take(point('b')).reply({ episode: row('b') });
  await settle();
  assertEquals(f.calls, []);
  held.reply({ progress: place(1) });
  await settle();
  f.save('waiting').reply({ progress: place(2) });
  await settle();
  const retry = f.save('b');
  assertEquals(retry.options.body, { positionMs: 700000 });
  retry.reply({ progress: place(700000, 3000) });
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

for (const source of ['point', 'page', 'event'] as const) {
  Deno.test(`${source} observation retires waiting manual receipt exactly once`, async () => {
    const f = fixture();
    const view = source === 'event' ? await f.channel() : undefined;
    f.capture('busy', 1);
    const held = f.save('busy');
    const outcomes: string[] = [];
    const marking = f.owner.mutate(row(), { isPlayed: true }).then(
      () => outcomes.push('written'),
      (error) => outcomes.push(error.name),
    );
    const newer = row('a', place(2400000, 2000));
    if (source === 'point') {
      const read = f.podcasts.episode('a', new AbortController().signal);
      f.take(point()).reply({ episode: newer });
      await read;
    } else if (source === 'page') {
      const channel = await f.channel([newer]);
      channel.dispose();
    } else {
      f.change();
      const read = f.take(point());
      assertEquals(view!.episodes.state.busy, false);
      assertEquals(
        f.calls,
        [],
        'visible and retained validation share one GET',
      );
      read.reply({ episode: newer });
    }
    await settle();
    assertEquals(outcomes, ['AbortError']);
    held.reply({ progress: place(1) });
    await settle();
    f.owner.close();
    assertEquals(f.calls, []);
    f.reset();
    await marking;
    assertEquals(outcomes, ['AbortError']);
    view?.dispose();
  });
}

Deno.test('later server timestamp retires failed place in offset time, equality alone does not', async () => {
  const f = fixture();
  f.offset(100000);
  await f.fail();
  f.reconnect();
  f.take(point()).reply({ episode: row('a', place(2400000, 101001)) });
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('retry preserves original server-time floor rather than relabeling failed history', async () => {
  const f = fixture();
  f.offset(100000);
  await f.fail();
  f.clock.tick(60000);
  f.reconnect();
  f.take(point()).reply({ episode: row('a', place(50, 101000)) });
  await settle();
  f.save().reject(new Error('Offline again'));
  await settle();
  f.reconnect();
  f.take(point()).reply({ episode: row('a', place(2400000, 101001)) });
  await settle();
  f.owner.close();
  assertEquals(f.calls, [], 'later than original floor must retire the retry');
  f.reset();
});

Deno.test('current moved playback saves fresh facts without retrying a failed left episode', async () => {
  const f = fixture();
  await f.fail('left');
  const current = await f.fail('a', 600000);
  current.run.playing();
  current.move(700000.999);
  f.clock.tick(15000);
  const moved = f.save();
  assertEquals(moved.options.body, { positionMs: 700000 });
  moved.reply({ progress: place(700000, 16001) });
  await settle();
  assertEquals(f.calls, []);
  f.reconnect();
  f.take(point('left')).reply({
    episode: row('left', place(2400000, 16002)),
  });
  await settle();
  current.run.pause();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('an explicit successful same-ms seek is fresh intent even after a failed save', async () => {
  const f = fixture();
  const current = await f.fail();
  current.run.seek(600000);
  current.run.pause();
  const sought = f.save();
  assertEquals(sought.options.body, { positionMs: 600000 });
  sought.reply({ progress: place(600000, 2000) });
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('fresh explicit movement after retirement uses the observed server floor', async () => {
  const f = fixture();
  const current = await f.fail();
  const fresh = f.podcasts.episode('a', new AbortController().signal);
  const newer = row('a', place(2400000, 100000));
  f.take(point()).reply({ episode: newer });
  await fresh;
  current.move(700000);
  current.run.pause();
  const moved = f.save();
  const again = f.podcasts.episode('a', new AbortController().signal);
  f.take(point()).reply({ episode: newer });
  await again;
  moved.reject(new Error('Offline'));
  await settle();
  f.reconnect();
  f.take(point()).reply({ episode: newer });
  await settle();
  const retry = f.save();
  assertEquals(retry.options.body, { positionMs: 700000 });
  retry.reply({ progress: place(700000, 100001) });
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('own ACK publication advances waiting floor before observation feedback', async () => {
  const f = fixture();
  f.capture('a', 600000);
  const old = f.save();
  f.capture('a', 700000);
  old.reply({ progress: place(600000, 5000) });
  await settle();
  const next = f.save();
  assertEquals(next.options.body, { positionMs: 700000 });
  next.reject(new Error('Offline'));
  await settle();
  f.reconnect();
  f.take(point()).reply({ episode: row('a', place(600000, 5000)) });
  await settle();
  f.save().reply({ progress: place(700000, 5001) });
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  assert(f.observations.some(([, p]) => p?.changedAtMs === 5000));
  f.reset();
});

Deno.test('observation during admitted PUT cannot cancel it or revive it after failure', async () => {
  const f = fixture();
  f.capture();
  const held = f.save();
  const fresh = f.podcasts.episode('a', new AbortController().signal);
  f.take(point()).reply({ episode: row('a', place(2400000, 2000)) });
  await fresh;
  assertEquals(held.options.signal?.aborted, false);
  held.reject(new Error('Offline'));
  await settle();
  f.reconnect();
  f.owner.close();
  assertEquals(
    f.calls,
    [],
    'an observed obsolete submission is not a failed retry',
  );
  f.reset();
});

Deno.test('dirty event validation joins visible reader and waits for its fresh follow-up', async () => {
  const f = fixture();
  const view = await f.channel();
  await f.fail();
  f.change();
  const first = f.take(point());
  f.change();
  f.change();
  first.reply({ episode: row() });
  await settle();
  const last = f.take(point());
  assertEquals(f.calls, [], 'dirty old reply must not authorize a PUT');
  last.reply({ episode: row('a', place(2400000, 2000)) });
  await settle();
  assertEquals(f.calls, []);
  assertEquals(
    view.episodes.state.data?.items[0].progress?.positionMs,
    2400000,
  );
  assertEquals(view.episodes.state.busy, false);
  view.dispose();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('dirty named and wildcard events revalidate leased retained IDs away from pages', async () => {
  const f = fixture();
  await f.fail();
  f.reconnect();
  const first = f.take(point());
  f.change(['unrelated']);
  assertEquals(f.calls, []);
  f.change('*');
  first.reply({ episode: row() });
  await settle();
  const last = f.take(point());
  assertEquals(f.calls, [], 'no retry from a dirty retained read');
  last.reply({ episode: row('a', place(2400000, 2000)) });
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

for (
  const boundary of [
    'new-fact',
    'reset',
    'sign-out',
    'generation',
    'feature',
    'close',
  ] as const
) {
  Deno.test(`held recovery validation is fenced by ${boundary}`, async () => {
    const f = fixture();
    await f.fail();
    f.reconnect();
    const held = f.take(point());
    if (boundary === 'new-fact') {
      f.capture('a', 800000);
      f.save().reply({ progress: place(800000, 3000) });
    }
    if (boundary === 'reset') f.reset();
    if (boundary === 'sign-out') f.active(false);
    if (boundary === 'generation') f.api.advanceGeneration();
    if (boundary === 'feature') f.enabled(false);
    if (boundary === 'close') f.owner.close();
    held.reply({ episode: row('a', place(2400000, 4000)) });
    await settle();
    assertEquals(f.calls, [], 'held old validation cannot dispatch');
    assertEquals(
      f.observations.some(([, progress]) => progress?.changedAtMs === 4000),
      false,
      'a fenced validation cannot publish old progress',
    );
    f.reset();
  });
}

Deno.test('validation read failure stays failed, a later reconnect can recover without a storm', async () => {
  const f = fixture();
  await f.fail();
  f.reconnect();
  f.take(point()).reject(new Error('Offline read'));
  await settle();
  f.clock.tick(60000);
  assertEquals(f.calls, []);
  f.reconnect();
  f.take(point()).reply({ episode: row() });
  await settle();
  f.save().reply({ progress: place(600000, 2000) });
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('one aborted lease cannot cancel a shared visible or leased point read', async () => {
  const f = fixture();
  const one = new AbortController();
  const two = new AbortController();
  const first = f.podcasts.revalidateEpisode('a', one.signal);
  const rejection = assertRejects(() => first, DOMException);
  const held = f.take(point());
  const second = f.podcasts.revalidateEpisode('a', two.signal);
  const visible = f.podcasts.openEpisode('a');
  one.abort();
  await rejection;
  assertEquals(held.options.signal?.aborted, false);
  visible.dispose();
  assertEquals(held.options.signal?.aborted, false);
  held.reply({ episode: row('a', place(2400000, 2000)) });
  assertEquals((await second).progress?.positionMs, 2400000);
  f.change();
  f.reconnect();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('fresh Play keeps its own new read while recovery shares the point reader', async () => {
  const f = fixture();
  await f.fail();
  f.reconnect();
  const recovering = f.take(point());
  const playing = f.owner.prepare(row(), new AbortController().signal);
  const fresh = f.take(point());
  assertEquals(f.calls, []);
  fresh.reply({ episode: row('a', place(2400000, 2000)) });
  assertEquals((await playing).positionMs, 2400000);
  assertEquals(recovering.options.signal?.aborted, true);
  recovering.reply({ episode: row() });
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('last lease abort cancels point and late reply cannot publish or seed', async () => {
  const f = fixture();
  const controller = new AbortController();
  const read = f.podcasts.revalidateEpisode('a', controller.signal);
  const rejection = assertRejects(() => read, DOMException);
  const held = f.take(point());
  controller.abort();
  await rejection;
  assert(held.options.signal?.aborted);
  held.reply({ episode: row('a', place(2400000, 9000)) });
  await settle();
  assertEquals(f.observations, []);
  const next = f.podcasts.openEpisode('a');
  f.take(point()).reply({ episode: row() });
  await settle();
  assertEquals(next.state.data?.progress, null);
  next.dispose();
  f.reset();
});

for (
  const boundary of [
    'abort',
    'reset',
    'generation',
    'sign-out',
    'feature',
  ] as const
) {
  Deno.test(`fresh Play detail cannot observe old progress at ${boundary}`, async () => {
    const f = fixture();
    const controller = new AbortController();
    const read = f.podcasts.episode('a', controller.signal);
    const rejection = ['abort', 'reset', 'generation'].includes(boundary)
      ? assertRejects(() => read, DOMException)
      : undefined;
    const held = f.take(point());
    if (boundary === 'abort') controller.abort();
    if (boundary === 'reset') f.reset();
    if (boundary === 'generation') f.api.advanceGeneration();
    if (boundary === 'sign-out') f.active(false);
    if (boundary === 'feature') f.enabled(false);
    held.reply({ episode: row('a', place(2400000, 2000)) });
    if (rejection) await rejection;
    else await read;
    assertEquals(f.observations, []);
    f.reset();
  });
}
