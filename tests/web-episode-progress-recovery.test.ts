import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  createEpisodeProgress,
  type EpisodeProgressBody,
} from '../web/src/client/episode-progress.ts';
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
    run.playing();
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

for (
  const ingress of ['direct', 'prepare', 'point', 'page', 'event', 'leased']
) {
  for (
    const body of [
      { positionMs: 700000 },
      { positionMs: 0 },
      { isPlayed: true },
      { isPlayed: false },
    ] as EpisodeProgressBody[]
  ) {
    Deno.test(`attribution ${ingress} before ACK preserves ${JSON.stringify(body)}`, async () => {
      const f = fixture();
      const visible = ingress === 'event' ? await f.channel() : undefined;
      f.capture();
      const old = f.save();
      const outcomes: string[] = [];
      const manual = f.owner.mutate(row(), body).then(
        () => outcomes.push('written'),
        (error) => outcomes.push(error.name),
      );
      const own = place(600000, 5000);
      if (ingress === 'direct') f.owner.observe('a', own);
      if (ingress === 'prepare') {
        assertEquals(
          (await f.owner.prepare(
            row('a', own),
            new AbortController().signal,
            true,
          ))
            .positionMs,
          'positionMs' in body ? body.positionMs : body.isPlayed ? 0 : 600000,
          'prepare must honor the classifier before the old receipt',
        );
      }
      if (ingress === 'point' || ingress === 'leased') {
        const read = ingress === 'point'
          ? f.podcasts.episode('a', new AbortController().signal)
          : f.podcasts.revalidateEpisode('a', new AbortController().signal);
        f.take(point()).reply({ episode: row('a', own) });
        await read;
      }
      if (ingress === 'page') (await f.channel([row('a', own)])).dispose();
      if (ingress === 'event') {
        f.change();
        f.take(point()).reply({ episode: row('a', own) });
      }
      await settle();
      assertEquals(outcomes, [], 'early podcasts publication cannot retire B');
      old.reply({ progress: own });
      await settle();
      const next = f.save();
      assertEquals(next.options.body, body);
      next.reply({
        progress: place(
          'positionMs' in body ? body.positionMs : 600000,
          5001,
          'isPlayed' in body && body.isPlayed,
        ),
      });
      await manual;
      assertEquals(outcomes, ['written']);
      visible?.dispose();
      f.reset();
    });
  }
}

for (const mark of [false, true]) {
  for (const competitor of ['different', 'same-time', 'later-match', 'own']) {
    Deno.test(`attribution receipt resolves ${competitor}, old mark=${mark}`, async () => {
      const f = fixture();
      const first = mark
        ? f.owner.mutate(row('a', place(10)), { isPlayed: true })
        : undefined;
      if (!mark) f.capture();
      const old = f.save();
      const outcomes: string[] = [];
      const manual = f.owner.mutate(row(), { positionMs: 0 }).then(
        () => outcomes.push('written'),
        (error) => outcomes.push(error.name),
      );
      // Explicit marks preserve the server's preceding position, not our 10.
      const own = place(600000, 5000, mark);
      const observed = competitor === 'different'
        ? place(2400000, 5001, !mark)
        : competitor === 'same-time'
        ? place(600001, 5000, mark)
        : competitor === 'later-match'
        ? { ...own, changedAtMs: 5001 }
        : own;
      f.owner.observe('a', observed);
      await settle();
      if (competitor === 'different' || (!mark && competitor === 'same-time')) {
        assertEquals(
          outcomes,
          ['AbortError'],
          'incompatible content is immediate',
        );
      } else {assertEquals(
          outcomes,
          [],
          'compatible content waits for exact receipt',
        );}
      old.reply({ progress: own });
      await first;
      await settle();
      if (competitor === 'own') {
        const next = f.save();
        assertEquals(next.options.body, { positionMs: 0 });
        next.reply({ progress: place(0, 5002) });
      } else {
        assertEquals(outcomes, ['AbortError']);
        assertEquals(f.calls, []);
        assertEquals(
          (await f.owner.prepare(
            row('a', observed),
            new AbortController().signal,
            true,
          ))
            .positionMs,
          observed.isPlayed ? 0 : observed.positionMs,
        );
      }
      await manual;
      f.reset();
    });
  }
}

Deno.test('lost ACK cannot attribute matching content or invent a commit receipt', async () => {
  const f = fixture();
  f.capture();
  const old = f.save();
  const outcomes: string[] = [];
  const manual = f.owner.mutate(row(), { positionMs: 0 }).then(
    () => outcomes.push('written'),
    (error) => outcomes.push(error.name),
  );
  f.owner.observe('a', place(600000, 5000));
  await settle();
  assertEquals(outcomes, [], 'compatible content alone is not writer identity');
  old.reject(new Error('ACK lost'));
  await settle();
  assertEquals(
    outcomes,
    ['AbortError'],
    'no successful receipt proves authorship',
  );
  await manual;
  f.reconnect();
  await f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

Deno.test('same-timestamp distinct content after own ACK still retires a newer waiting intent', async () => {
  const f = fixture();
  f.capture();
  f.save().reply({ progress: place(600000, 5000) });
  await settle();
  f.capture('busy', 1);
  const held = f.save('busy');
  const manual = f.owner.mutate(row(), { positionMs: 0 });
  const rejected = assertRejects(() => manual, DOMException, 'Session changed');
  f.owner.observe('a', place(600001, 5000));
  await rejected;
  held.reply({ progress: place(1) });
  await settle();
  await f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

for (const delta of [1, 2, 50]) {
  for (const newer of [false, true]) {
    Deno.test(`idle failed pause ${delta}ms drift retains recovery newer=${newer}`, async () => {
      const f = fixture();
      const current = await f.fail('a', 6056);
      current.move(6056 + delta);
      f.owner.hidden();
      assertEquals(f.calls, [], 'drift cannot replace the failed pause fact');
      f.reconnect();
      f.take(point()).reply({
        episode: row('a', newer ? place(62000, 2000) : null),
      });
      await settle();
      if (!newer) {
        const retry = f.save();
        assertEquals(retry.options.body, { positionMs: 6056 });
        retry.reply({ progress: place(6056, 2001) });
        await settle();
      }
      current.run.pause();
      f.owner.hidden();
      f.owner.close();
      assertEquals(f.calls, []);
      f.reset();
    });
  }
}

type RetryKind = 'position' | 'played' | 'not-played' | 'terminal';

async function queuedValidation(kind: RetryKind) {
  const f = fixture();
  const body: EpisodeProgressBody = kind === 'position'
    ? { positionMs: 600000 }
    : { isPlayed: kind !== 'not-played' };
  let rejected: Promise<unknown> | undefined;
  if (kind === 'position') f.capture();
  else if (kind === 'terminal') {
    f.owner.start(row(), 0, () => 600000).end();
  } else {
    const marking = f.owner.mutate(row(), body);
    rejected = assertRejects(() => marking, Error, 'Offline');
  }
  const first = f.save();
  assertEquals(first.options.body, body);
  first.reject(new Error('Offline'));
  await rejected;
  await settle();
  f.capture('b', 10);
  const held = f.save('b');
  f.reconnect();
  f.take(point()).reply({ episode: row() });
  await settle();
  assertEquals(f.calls, [], 'validated retry waits behind B');
  f.change();
  const checking = f.take(point());
  assertEquals(f.calls, [], 'private event starts one shared point read');
  return { f, body, held, checking };
}

for (const kind of ['position', 'played', 'not-played', 'terminal'] as const) {
  for (const newer of [true, false]) {
    Deno.test(`queued validation ${kind} skips pending retry, newer=${newer}`, async () => {
      const { f, body, held, checking } = await queuedValidation(kind);
      f.capture('c', 20);
      held.reply({ progress: place(10) });
      await settle();
      const unrelated = f.save('c');
      assertEquals(unrelated.options.body, { positionMs: 20 });
      assertEquals(f.calls, [], 'no A PUT during its own pending validation');
      unrelated.reply({ progress: place(20) });
      await settle();
      assertEquals(f.calls, [], 'idle lane still cannot bypass validation');
      const authoritative = place(2400000, newer ? 2000 : 0);
      checking.reply({ episode: row('a', authoritative) });
      await settle();
      if (!newer) {
        const retry = f.save();
        assertEquals(retry.options.body, body);
        retry.reply({
          progress: place(600000, 2001, 'isPlayed' in body && body.isPlayed),
        });
        await settle();
      } else {
        assertEquals(f.calls, [], 'new server place retires stale retry');
        const fresh = f.podcasts.episode('a', new AbortController().signal);
        f.take(point()).reply({ episode: row('a', authoritative) });
        assertEquals((await fresh).progress, authoritative);
        assertEquals(
          (await f.owner.prepare(
            row('a', authoritative),
            new AbortController().signal,
            true,
          )).positionMs,
          2400000,
        );
      }
      f.owner.close();
      assertEquals(f.calls, []);
      f.reset();
    });
  }

  for (const close of [false, true]) {
    Deno.test(`queued validation ${kind} failed second read stays uncertain, close=${close}`, async () => {
      const { f, body, held, checking } = await queuedValidation(kind);
      f.capture('c', 20);
      checking.reject(new Error('Offline read'));
      await settle();
      held.reply({ progress: place(10) });
      await settle();
      const unrelated = f.save('c');
      assertEquals(unrelated.options.body, { positionMs: 20 });
      unrelated.reply({ progress: place(20) });
      await settle();
      f.clock.tick(60000);
      assertEquals(f.calls, [], 'failed read admits no retry or read loop');
      if (close) f.owner.close();
      else {
        f.reconnect();
        f.take(point()).reply({ episode: row() });
        await settle();
        const retry = f.save();
        assertEquals(retry.options.body, body);
        retry.reply({
          progress: place(600000, 62000, 'isPlayed' in body && body.isPlayed),
        });
        await settle();
        f.owner.close();
      }
      assertEquals(f.calls, []);
      f.reset();
    });
  }

  Deno.test(`queued validation ${kind} close snapshots eligibility before cancelling reads`, async () => {
    const { f, held, checking } = await queuedValidation(kind);
    f.capture('c', 20);
    const manual = f.owner.mutate(row('d'), { isPlayed: false });
    f.owner.close();
    const finalB = f.save('b');
    assertEquals(finalB.options.keepalive, true);
    assertEquals(finalB.options.body, { positionMs: 10 });
    const movement = f.save('c');
    const mark = f.save('d');
    assertEquals(movement.options.body, { positionMs: 20 });
    assertEquals(mark.options.body, { isPlayed: false });
    assertEquals(movement.options.keepalive, true);
    assertEquals(mark.options.keepalive, true);
    assertEquals(checking.options.signal?.aborted, true);
    assertEquals(f.calls, [], 'close cannot promote A by cancelling its check');
    movement.reply({ progress: place(20) });
    mark.reply({ progress: place(30, 2000) });
    assertEquals(await manual, place(30, 2000));
    held.reply({ progress: place(10) });
    finalB.reply({ progress: place(10) });
    checking.reply({ episode: row() });
    await settle();
    f.owner.close();
    assertEquals(
      f.calls,
      [],
      'late completion and repeated close cannot retry A',
    );
    f.reset();
  });
}

for (const isPlayed of [true, false]) {
  Deno.test(`queued validation failed before close settles manual ${isPlayed} receipt and retains history`, async () => {
    const f = fixture();
    f.capture('b', 10);
    const held = f.save('b');
    const outcomes: string[] = [];
    const marking = f.owner.mutate(row('a', place(600000)), { isPlayed }).then(
      () => outcomes.push('written'),
      (error) => outcomes.push(error.name),
    );
    f.change();
    f.take(point()).reject(new Error('Offline read'));
    await settle();
    assertEquals(outcomes, [], 'failed validation supplies no save receipt');
    const eligible = f.owner.mutate(row('c'), { isPlayed: !isPlayed });
    f.owner.close();
    const finalB = f.save('b');
    assertEquals(finalB.options.keepalive, true);
    const unrelated = f.save('c');
    assertEquals(unrelated.options.body, { isPlayed: !isPlayed });
    assertEquals(unrelated.options.keepalive, true);
    await settle();
    assertEquals(outcomes, ['AbortError'], 'close settles retained receipt');
    assertEquals(
      (await f.owner.prepare(row(), new AbortController().signal, true))
        .positionMs,
      isPlayed ? 0 : 600000,
      'settling the receipt must not delete retained history',
    );
    held.reply({ progress: place(10) });
    finalB.reply({ progress: place(10) });
    unrelated.reply({ progress: place(20, 2000, !isPlayed) });
    assertEquals(await eligible, place(20, 2000, !isPlayed));
    await settle();
    f.owner.close();
    f.reset();
    await marking;
    assertEquals(outcomes, ['AbortError']);
    assertEquals(
      f.calls,
      [],
      'failed validation cannot admit an uncertain PUT',
    );
  });

  Deno.test(`queued validation close keeps submitted and eligible ${isPlayed} receipts on their ACKs`, async () => {
    const f = fixture();
    const outcomes: string[] = [];
    const submitted = f.owner.mutate(row('b'), { isPlayed }).then(
      (progress) => {
        outcomes.push('b');
        return progress;
      },
    );
    const held = f.save('b');
    const eligible = f.owner.mutate(row('c'), { isPlayed: !isPlayed }).then(
      (progress) => {
        outcomes.push('c');
        return progress;
      },
    );
    f.owner.close();
    const finalB = f.save('b');
    assertEquals(finalB.options.keepalive, true);
    assertEquals(finalB.options.body, { isPlayed });
    const close = f.save('c');
    assertEquals(close.options.keepalive, true);
    assertEquals(close.options.body, { isPlayed: !isPlayed });
    await settle();
    assertEquals(
      outcomes,
      [],
      'close cannot replace admitted request receipts',
    );
    close.reply({ progress: place(20, 2000, !isPlayed) });
    assertEquals(await eligible, place(20, 2000, !isPlayed));
    assertEquals(outcomes, ['c']);
    held.reply({ progress: place(10, 2001, isPlayed) });
    assertEquals(await submitted, place(10, 2001, isPlayed));
    finalB.reply({ progress: place(10, 2001, isPlayed) });
    await settle();
    f.owner.close();
    f.reset();
    assertEquals(outcomes, ['c', 'b']);
    assertEquals(f.calls, []);
  });

  Deno.test(`queued validation close settles unsent manual ${isPlayed} receipt once`, async () => {
    const f = fixture();
    f.capture('b', 10);
    const held = f.save('b');
    const outcomes: string[] = [];
    const marking = f.owner.mutate(row(), { isPlayed }).then(
      () => outcomes.push('written'),
      (error) => outcomes.push(error.name),
    );
    f.change();
    const checking = f.take(point());
    f.capture('c', 20);
    f.owner.close();
    const finalB = f.save('b');
    assertEquals(finalB.options.keepalive, true);
    const unrelated = f.save('c');
    assertEquals(unrelated.options.body, { positionMs: 20 });
    assertEquals(unrelated.options.keepalive, true);
    assertEquals(
      f.calls,
      [],
      'close must not submit the uncertain manual fact',
    );
    assertEquals(checking.options.signal?.aborted, true);
    await settle();
    assertEquals(outcomes, ['AbortError'], 'close settles an excluded receipt');
    held.reply({ progress: place(10) });
    finalB.reply({ progress: place(10) });
    unrelated.reply({ progress: place(20) });
    checking.reply({ episode: row() });
    await settle();
    f.owner.close();
    f.reset();
    await marking;
    assertEquals(
      outcomes,
      ['AbortError'],
      'late completion cannot settle twice',
    );
    assertEquals(f.calls, []);
  });
}

Deno.test('queued validation old completion cannot retire or unblock a replacement fact', async () => {
  const { f, held, checking } = await queuedValidation('position');
  const manual = f.owner.mutate(row(), { isPlayed: false });
  assertEquals(checking.options.signal?.aborted, true);
  f.change();
  const replacementCheck = f.take(point());
  f.capture('c', 20);
  checking.reply({ episode: row('a', place(2400000, 2000)) });
  await settle();
  assertEquals(f.calls, [], 'replacement still waits for the occupied lane');
  held.reply({ progress: place(10) });
  await settle();
  f.save('c').reply({ progress: place(20) });
  await settle();
  assertEquals(
    f.calls,
    [],
    'old completion cannot clear the replacement check',
  );
  replacementCheck.reply({ episode: row() });
  await settle();
  const replacement = f.save();
  assertEquals(replacement.options.body, { isPlayed: false });
  replacement.reply({ progress: place(600000, 2001) });
  assertEquals(await manual, place(600000, 2001));
  await settle();
  f.owner.close();
  assertEquals(f.calls, []);
  f.reset();
});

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
  const sought = f.save();
  assertEquals(sought.options.body, { positionMs: 600000 });
  sought.reply({ progress: place(600000, 2000) });
  await settle();
  current.run.pause();
  assertEquals(
    f.calls,
    [],
    'immediate seek checkpoint is not repeated on pause',
  );
  current.run.playing();
  current.move(700000.999);
  f.clock.tick(15000);
  const moved = f.save();
  assertEquals(moved.options.body, { positionMs: 700000 });
  moved.reply({ progress: place(700000, 16001) });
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
  current.run.playing();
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

for (const pending of ['failed', 'waiting'] as const) {
  for (const newer of [false, true]) {
    Deno.test(`page return cancelled ${pending} validation is checked afresh newer=${newer}`, async () => {
      const f = fixture();
      let busy: ReturnType<typeof f.save> | undefined;
      let marking: Promise<unknown> | undefined;
      if (pending === 'failed') await f.fail();
      else {
        f.capture('busy', 10);
        busy = f.save('busy');
        marking = f.owner.mutate(row(), { isPlayed: true }).catch((error) =>
          error.name
        );
      }
      f.change();
      const old = f.take(point());
      const closing = f.owner.close();
      const finalBusy = busy ? f.save('busy') : undefined;
      assertEquals(old.options.signal?.aborted, true);
      assertEquals(
        f.calls,
        [],
        'cancelling validation is not permission to send',
      );
      // A reconnect while closed is deliberately missed; no second event is needed.
      f.reconnect();
      assertEquals(f.calls, []);
      f.owner.start(row('idle'), 0, () => 0);
      const fresh = f.take(point());
      assertEquals(f.calls, [], 'one retained owner, one fresh validation');
      old.reply({ episode: row('a', place(2400000, 9000)) });
      busy?.reply({ progress: place(10, 1000) });
      finalBusy?.reply({ progress: place(10, 1000) });
      await closing;
      await settle();
      assertEquals(
        f.calls,
        [],
        'old abort callback cannot clear or publish over fresh validation',
      );
      assertEquals(
        f.observations.some(([, p]) => p?.changedAtMs === 9000),
        false,
      );
      fresh.reply({ episode: row('a', newer ? place(2400000, 2000) : null) });
      await settle();
      if (!newer) {
        const retry = f.save();
        assertEquals(
          retry.options.body,
          pending === 'failed' ? { positionMs: 600000 } : { isPlayed: true },
        );
        retry.reply({ progress: place(600000, 2001, pending === 'waiting') });
        await settle();
      } else {
        assertEquals(
          f.calls,
          [],
          'newer server place wins instead of replaying retained history',
        );
        assertEquals(
          (await f.owner.prepare(
            row('a', place(2400000, 2000)),
            new AbortController().signal,
            true,
          )).positionMs,
          2400000,
        );
      }
      if (marking) {
        assertEquals(
          await marking,
          'AbortError',
          'closed receipt stays settled',
        );
      }
      await f.owner.close();
      assertEquals(f.calls, []);
      f.reset();
    });
  }
}

for (const admission of ['start', 'mutate'] as const) {
  Deno.test(`page return ${admission} recovers missed reconnect and keeps live subscriptions`, async () => {
    const f = fixture();
    await f.fail();
    await f.owner.close();
    f.reconnect();
    f.change();
    assertEquals(f.calls, [], 'idle restored owner stays closed');
    let manual: Promise<PodcastProgress> | undefined;
    if (admission === 'start') f.owner.start(row('idle'), 0, () => 0);
    else manual = f.owner.mutate(row('manual'), { isPlayed: true });
    const manualWrite = manual ? f.save('manual') : undefined;
    const reopening = f.take(point());
    assertEquals(f.calls, []);
    manualWrite?.reply({ progress: place(0, 1001, true) });
    await manual;
    reopening.reject(new Error('Still offline'));
    await settle();
    f.reconnect();
    const reconnect = f.take(point());
    assertEquals(
      f.calls,
      [],
      'reopening does not duplicate reconnect subscriptions',
    );
    reconnect.reject(new Error('Read failed'));
    await settle();
    f.change();
    const changed = f.take(point());
    assertEquals(f.calls, [], 'one private event read');
    changed.reply({ episode: row('a', place(2400000, 2000)) });
    await settle();
    assertEquals(f.calls, [], 'newer private place retires stale intent');
    await f.owner.close();
    f.reset();
  });
}

Deno.test('page return preserves acknowledged own rows and the original server-time floor', async () => {
  const f = fixture();
  f.offset(100000);
  f.capture('a', 600000);
  const old = f.save();
  f.capture('a', 700000);
  old.reply({ progress: place(600000, 105000) });
  await settle();
  f.save().reject(new Error('Offline'));
  await settle();
  await f.owner.close();
  f.clock.tick(60000);
  f.owner.start(row('idle'), 0, () => 0);
  const checking = f.take(point());
  // The exact older own receipt remains ours, not a competing server edit.
  checking.reply({ episode: row('a', place(600000, 105000)) });
  await settle();
  const retry = f.save();
  assertEquals(retry.options.body, { positionMs: 700000 });
  retry.reject(new Error('Offline again'));
  await settle();
  f.reconnect();
  // Reopen must not relabel the old fact at today's larger serverNow().
  f.take(point()).reply({ episode: row('a', place(2400000, 105001)) });
  await settle();
  assertEquals(f.calls, [], 'a later-than-original server row wins');
  await f.owner.close();
  f.reset();
});

Deno.test('page return manual intent supersedes its failed fact without clearing other retained history', async () => {
  const f = fixture();
  await f.fail();
  await f.fail('b', 700000);
  await f.owner.close();
  const manual = f.owner.mutate(row(), { positionMs: 0 });
  const write = f.save();
  const recovering = f.take(point('b'));
  assertEquals(
    f.calls,
    [],
    'superseded own history does not need a recovery read',
  );
  write.reply({ progress: place(0, 2000) });
  await manual;
  recovering.reply({ episode: row('b', place(2400000, 2001)) });
  await settle();
  await f.owner.close();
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

for (const seen of ['while it is sent', 'after it ended'] as const) {
  for (const other of [false, true]) {
    Deno.test(`a replaced save which the server had stored${other ? ', and then one of another device,' : ''} is seen ${seen}: the newer place ${other ? 'gives way' : 'is sent again'} after its failure`, async () => {
      const f = fixture();
      const { run, move } = f.capture('a', 7000);
      const old = f.save();
      const ended = Promise.withResolvers<void>();
      old.options.signal?.addEventListener('abort', () => {
        void (seen === 'while it is sent' ? ended.promise : Promise.resolve())
          .then(() => old.reject(old.options.signal?.reason));
      });
      move(9000);
      run.seek(9000);
      f.owner.hidden();
      const newer = f.save();
      assertEquals(newer.options.body, { positionMs: 9000 });
      await settle();
      f.owner.observe('a', place(7000, 5000));
      if (other) f.owner.observe('a', place(8000, 6000));
      ended.resolve();
      await settle();
      newer.reject(new Error('Offline'));
      await settle();
      f.reconnect();
      const latest = other ? place(8000, 6000) : place(7000, 5000);
      if (other) assertEquals(f.calls, [], 'nothing is left to send');
      else {
        f.take(point()).reply({ episode: row('a', latest) });
        await settle();
        const again = f.save();
        assertEquals(again.options.body, { positionMs: 9000 });
        again.reply({ progress: place(9000, 7000) });
        await settle();
      }
      f.reset();
    });
  }
}
