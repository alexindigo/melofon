import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { createPlayer, type ShuffleSettings } from '../src/player.ts';
import { reconcilePlaybackSuccessor } from '../src/playback-successor.ts';
import { createRandomSource } from '../src/random-source.ts';
import type { SongRow } from '../src/library.ts';
import type { QueueMedia } from '../src/queue-source.ts';

function seeded(seed: number) {
  return createRandomSource(function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  });
}

function songs(...names: string[]): SongRow[] {
  return names.map((id) =>
    ({
      id,
      title: id,
      artistId: id,
      albumId: id,
      durationMs: 10,
    }) as SongRow
  );
}

function setup(
  method: ShuffleSettings['method'] = 'melofon',
  seed = 121,
) {
  let time = 0;
  const player = createPlayer({
    now: () => time,
    monotonicNow: () => time,
    rng: seeded(seed),
    shuffleSettings: { method, reshuffleOnAdd: false },
  });
  return {
    player,
    ids: () => player.queue().items.map(({ id }) => id),
    current: () => player.status().current?.id,
    pass(ms: number) {
      time += ms;
    },
    finish() {
      time += 10;
      return player.advanceEnded();
    },
  };
}

Deno.test('Melofon keeps the current run and played prefix; turning off continues in original order without repeats', () => {
  const { player, ids, current, finish } = setup();
  const original = player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
  player.play();
  const before = player.status();
  player.setShuffle(true);
  assertEquals(player.status(), { ...before, shuffle: true });
  player.playOccurrence(original[3].id);
  assertEquals(ids().slice(0, 2), [1, 4]);
  player.previous();
  assertEquals(current(), 1);
  player.next();
  assertEquals(current(), 4);
  player.setShuffle(false);
  assertEquals(ids(), [1, 4, 5, 2, 3]);
  assertEquals(finish(), 'player');
  assertEquals(current(), 5);
  player.next();
  assertEquals(current(), 2);
  player.next();
  assertEquals(current(), 3);
  assertEquals(finish(), 'player+queue');
  assertEquals(player.status().state, 'stop');
  assertEquals(ids(), [1, 2, 3, 4, 5]);
});

Deno.test('original order survives a Melofon repeat-all round', () => {
  const { player, ids, current, finish } = setup();
  player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
  player.setShuffle(true);
  const firstRound = ids();
  player.setRepeat('all');
  player.play(firstRound.length - 1);
  const prepared = player.successorPlan('natural');
  assert(prepared.roundPreview);
  assertEquals(
    player.successorPlan('natural').roundPreview === prepared.roundPreview,
    true,
  );
  assertEquals(ids(), firstRound);
  assertEquals(finish(), 'player+queue');
  assertEquals(current(), prepared.entryId);
  assertEquals(ids(), prepared.roundPreview.order);
  player.setShuffle(false);
  player.play(ids().length - 1);
  assertEquals(finish(), 'player+queue');
  assertEquals(ids(), [1, 2, 3, 4, 5]);
  assertEquals(current(), 1);
});

Deno.test('Refreshing station facts keeps the prepared next round and publishes the new facts', () => {
  const { player, ids, current, finish } = setup();
  const station: QueueMedia = {
    reference: { kind: 'station', id: 'station' },
    facts: {
      kind: 'web',
      url: 'http://radio.home/live',
      title: 'Old name',
      artistName: null,
      mode: 'live',
      durationMs: null,
      seekable: false,
      streamTitle: null,
      streamUrl: null,
    },
  };
  const [entry] = player.queueAddSources([station]);
  player.queueAdd(songs('A', 'B', 'C', 'D'));
  player.setRepeat('all');
  player.play(ids().length - 1);
  player.setShuffle(true);
  const prepared = player.successorPlan('natural');

  assert(player.replaceOccurrence(entry.id, {
    ...station,
    facts: { ...station.facts, title: 'New name' },
  }));
  const refreshed = player.successorPlan('natural');
  assert(reconcilePlaybackSuccessor(prepared, refreshed, prepared.entryId));
  assertEquals(finish(), 'player+queue');
  assertEquals(current(), prepared.entryId);
  assertEquals(ids(), prepared.candidates);
  const facts = player.queue().items.find(({ id }) => id === entry.id)?.facts;
  assert(facts?.kind === 'web');
  assertEquals(facts.title, 'New name');

  player.play(ids().length - 1);
  const beforeMove = player.successorPlan('natural');
  player.queueMove(ids()[0], 1);
  const afterMove = player.successorPlan('natural');
  assertEquals(reconcilePlaybackSuccessor(beforeMove, afterMove, null), null);
});

function movedRound() {
  const f = setup();
  f.player.queueAdd(songs('A', 'B', 'C', 'D'));
  f.player.play();
  f.player.setShuffle(true);
  for (const [id, index] of [[2, 1], [3, 2], [4, 3]]) {
    f.player.queueMove(id, index);
  }
  return f;
}

Deno.test('Previous from C to B, then shuffle off does not replay C', () => {
  const { player, ids, current, finish } = movedRound();
  player.next();
  player.next();
  assertEquals(current(), 3);
  player.previous();
  assertEquals(current(), 2);
  player.setShuffle(false);
  assertEquals(ids(), [1, 3, 2, 4]);
  assertEquals(current(), 2);
  finish();
  assertEquals(current(), 4);
});

Deno.test('Previous from C to B, then Next plays C from the list', () => {
  const { player, current, ids } = movedRound();
  player.next();
  player.next();
  player.previous();
  assertEquals(current(), 2);
  assertEquals(ids(), [1, 2, 3, 4]);
  player.next();
  assertEquals(current(), 3);
});

Deno.test('Moving an unplayed song into the played zone skips it until the next round', () => {
  const { player, ids, current, finish } = movedRound();
  player.setRepeat('all');
  player.queueMove(2, 0);
  assertEquals(ids(), [2, 1, 3, 4]);
  assertEquals(finish(), 'player');
  assertEquals(current(), 3);
  player.previous();
  assertEquals(current(), 1);
  player.next();
  assertEquals(current(), 3);
  player.next();
  assertEquals(current(), 4);
  assertEquals(finish(), 'player+queue');
  assertEquals(current(), ids()[0]);
  assertEquals([...ids()].sort(), [1, 2, 3, 4]);
});

Deno.test('Pre-shuffle permutes upcoming once; off and repeat all do not restore or re-shuffle', () => {
  const { player, ids, current, finish } = setup('preshuffle');
  player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
  player.play();
  player.setShuffle(true);
  assertEquals(current(), 1);
  const order = ids();
  assertNotEquals(order, [1, 2, 3, 4, 5]);
  assertEquals([...order].sort(), [1, 2, 3, 4, 5]);
  player.setShuffle(false);
  assertEquals(ids(), order);
  player.setRepeat('all');
  player.play(4);
  assertEquals(finish(), 'player');
  assertEquals(current(), order[0]);
  assertEquals(ids(), order);
});

for (const method of ['melofon', 'preshuffle', 'random'] as const) {
  Deno.test(`${method}: end and mix preserve existing order without the reshuffle flag; positions are play-order slots`, () => {
    const { player, ids, current } = setup(method);
    player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
    player.play();
    player.setShuffle(true);
    const before = ids();
    player.queueAdd(songs('F', 'G', 'H'));
    const end = ids();
    assertEquals(end.slice(0, 5), before);
    assertEquals(end.slice(5).sort(), [6, 7, 8]);
    if (method !== 'melofon') assertEquals(end.slice(5), [6, 7, 8]);
    player.queueAdd(songs('I', 'J', 'K'), 'mix');
    assertEquals(ids().filter((id) => id <= 8), end);
    if (method === 'random') assertEquals(ids().slice(8), [9, 10, 11]);
    else assert(ids().slice(1, 8).some((id) => id > 8));
    player.queueAdd(songs('L'), 1);
    assertEquals(ids()[1], 12);
    player.queueMove(12, 0);
    assertEquals(ids()[0], 12);
    assertEquals(current(), 1);
    const priorAdd = ids();
    player.configureShuffle({ method, reshuffleOnAdd: true });
    player.queueAdd(songs('M', 'N', 'O', 'P'));
    if (method === 'random') assertEquals(ids().slice(0, -4), priorAdd);
    else {
      assertEquals(ids().slice(0, 2), [12, 1]);
      assertNotEquals(ids().slice(2, -4), priorAdd.slice(2));
    }
  });
}

Deno.test('Random follows prepared picks and Previous history without reordering, honoring repeat single', () => {
  const { player, ids, current, finish } = setup('random');
  player.queueAdd(songs('A', 'B', 'C', 'D'));
  player.play();
  player.setShuffle(true);
  const order = ids();
  const next = player.successorPlan('natural').entryId;
  player.setRepeat('single');
  assertEquals(finish(), 'player');
  assertEquals(current(), 1);
  player.setRepeat('off');
  assertEquals(finish(), 'player');
  assertEquals(current(), next);
  player.previous();
  assertEquals(current(), 1);
  player.previous();
  assertEquals(current(), 1);
  player.playOccurrence(3);
  assertEquals(current(), 3);
  player.previous();
  assertEquals(current(), 1);
  for (let i = 0; i < 30; i++) {
    const previous = current();
    if (i % 2) player.next();
    else assertEquals(finish(), 'player');
    assertNotEquals(current(), previous);
    assertEquals(player.status().state, 'play');
  }
  assertEquals(ids(), order);
  player.setShuffle(false);
  assertEquals(ids(), order);
});

Deno.test('Random read-ahead without consume keeps the same pick chain after promotion', () => {
  const { player, current, finish } = setup('random');
  player.queueAdd(songs('A', 'B', 'C', 'D'));
  player.play();
  player.setShuffle(true);
  const plan = player.successorPlan('natural');
  assert(plan.entryId !== null && plan.randomUpcoming);
  const after = { plan, entryId: plan.entryId };
  const prepared = player.successorPlan('natural', undefined, after);
  const replanned = player.successorPlan('natural', undefined, {
    ...after,
    plan: player.successorPlan('natural'),
  });

  assertEquals(finish(), 'player');
  assertEquals(current(), after.entryId);
  const published = player.successorPlan('natural');
  assertEquals(prepared.randomUpcoming, published.randomUpcoming);
  assertEquals(replanned.randomUpcoming, published.randomUpcoming);
  assertEquals(prepared.randomUpcoming?.length, 8);
  assertEquals(
    prepared.randomUpcoming?.slice(0, -1),
    plan.randomUpcoming.slice(1),
  );
  assertEquals(prepared.entryId, published.entryId);
});

Deno.test('Random reconciles singleton growth, filters deleted picks and history, and clears all picks with the queue', () => {
  const { player, ids, current, finish } = setup('random');
  player.queueAdd(songs('A'));
  player.play();
  player.setShuffle(true);
  assertEquals(player.successorPlan('natural').entryId, 1);
  player.queueAdd(songs('B'));
  assertEquals(player.successorPlan('natural').entryId, 2);
  assertEquals(finish(), 'player');
  assertEquals(current(), 2);
  player.queueRemove(1);
  player.previous();
  assertEquals(current(), 2);
  assertEquals(
    player.successorPlan('natural').randomUpcoming,
    Array(8).fill(2),
  );
  player.queueAdd(songs('C', 'D'));
  player.setConsume(true);
  assertEquals(finish(), 'player+queue');
  assertEquals(ids(), [3, 4]);
  assert(!player.successorPlan('natural').randomUpcoming?.includes(2));
  player.queueClear();
  player.queueAdd(songs('E'));
  player.previous();
  assertEquals(current(), 5);
});

Deno.test('Random Previous returns to the last played occurrence after removing the current one', () => {
  const { player, current } = setup('random');
  player.queueAdd(songs('A', 'B', 'C', 'D'));
  player.play();
  player.setShuffle(true);
  player.playOccurrence(4);
  player.playOccurrence(2);

  player.queueRemove(2);
  assertEquals(current(), 3);
  player.previous();
  assertEquals(current(), 4);
});

Deno.test('Changing method while shuffled is off then on, without interrupting current playback', () => {
  const { player, ids, current } = setup();
  player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
  player.play();
  player.setShuffle(true);
  player.playOccurrence(4);
  const generation = player.status().generation;
  player.configureShuffle({ method: 'random', reshuffleOnAdd: false });
  assertEquals(ids(), [1, 4, 5, 2, 3]);
  assertEquals(current(), 4);
  assertEquals(player.status().shuffle, true);
  assertEquals(player.status().generation, generation);
  assertNotEquals(player.successorPlan('natural').entryId, 4);
});

for (const method of ['off', 'melofon', 'preshuffle', 'random'] as const) {
  Deno.test(`Playing an entry starts it from the beginning in every state and keeps the order: ${method}`, () => {
    const { player, ids, pass } = setup(method === 'off' ? undefined : method);
    player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
    player.play();
    if (method !== 'off') player.setShuffle(true);
    const order = ids();
    const { version } = player.queue();
    function playsFromStart(entryId: number) {
      player.playEntry(entryId);
      const { state, current, itemProgressMs } = player.status();
      assertEquals([state, current?.id, itemProgressMs], ['play', entryId, 0]);
      assertEquals(ids(), order);
      assertEquals(player.queue().version, version);
      pass(4);
      assertEquals(player.status().itemProgressMs, 4);
    }
    playsFromStart(order[3]);
    playsFromStart(order[3]);
    player.pause();
    playsFromStart(order[1]);
    player.pause('stop');
    playsFromStart(order[1]);
    player.stop();
    playsFromStart(order[4]);
    player.setRepeat('all');
    playsFromStart(order[0]);
  });
}

for (const method of ['melofon', 'random'] as const) {
  Deno.test(`Previous after playing an entry returns to the one heard before: ${method}`, () => {
    const { player, current } = setup(method);
    player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
    player.play();
    player.setShuffle(true);
    player.playEntry(4);
    player.playEntry(2);
    player.previous();
    assertEquals(current(), 4);
    // Going back and choosing again continues from the entry gone back to.
    player.playEntry(5);
    player.previous();
    assertEquals(current(), 4);
    player.playEntry(4);
    player.playEntry(3);
    player.previous();
    assertEquals(current(), 4);
  });
}

Deno.test('Melofon continues in queue order after a played entry and does not repeat it when turned off', () => {
  const { player, ids, current } = setup();
  player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
  player.play();
  player.setShuffle(true);
  const order = ids();
  player.playEntry(order[3]);
  player.previous();
  player.setShuffle(false);
  assertEquals(ids().indexOf(order[3]), 0, 'heard, so no longer upcoming');
  assertEquals(current(), 1);
  player.setShuffle(true);
  const reordered = ids();
  player.playEntry(reordered[2]);
  player.next();
  assertEquals(current(), reordered[3]);
});

Deno.test('Random takes a played entry out of its drawn picks and keeps the others in order', () => {
  let seen = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const { player, ids } = setup('random', seed);
    player.queueAdd(songs('A', 'B', 'C', 'D', 'E', 'F'));
    player.play();
    player.setShuffle(true);
    const picks = player.successorPlan('natural').randomUpcoming!;
    const chosen = ids()[1 + seed % 5];
    const others = picks.filter((id) => id !== chosen);
    // Two equal neighbors can't follow each other: redraw from there.
    const repeat = others.findIndex((id, i) => id === others[i - 1]);
    const kept = repeat < 0 ? others : others.slice(0, repeat);
    player.playEntry(chosen);
    const after = player.successorPlan('natural').randomUpcoming!;
    assertEquals(after.length, 8);
    assertEquals(after.slice(0, kept.length), kept);
    assert(!after.includes(chosen), `seed ${seed}: ${after}`);
    if (picks.includes(chosen)) seen++;
  }
  assert(seen > 100, 'most rounds had drawn the chosen entry');
});

Deno.test('Random keeps drawing in a queue of one or two entries', () => {
  const { player, current } = setup('random');
  player.queueAdd(songs('A'));
  player.setShuffle(true);
  player.playEntry(1);
  player.next();
  assertEquals(current(), 1);
  player.queueAdd(songs('B'));
  player.playEntry(2);
  player.next();
  assertEquals(current(), 1);
  player.next();
  assertEquals(current(), 2);
});

Deno.test('Playing an entry which is not in the queue changes nothing', () => {
  const { player, pass } = setup('random');
  player.queueAdd(songs('A', 'B', 'C'));
  player.play();
  player.setShuffle(true);
  pass(4);
  const before = [player.status(), player.queue(), player.shuffleSnapshot()];
  player.playEntry(99);
  assertEquals(
    [player.status(), player.queue(), player.shuffleSnapshot()],
    before,
  );
});

for (const method of ['off', 'melofon', 'preshuffle', 'random'] as const) {
  Deno.test(`Clearing what comes next leaves the current song alone: ${method}`, () => {
    const { player, ids, pass, finish } = setup(
      method === 'off' ? undefined : method,
    );
    player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
    player.play();
    if (method !== 'off') player.setShuffle(true);
    const order = ids();
    player.playEntry(order[3]);
    player.playEntry(order[1]);
    const source = player.openSource(order[1], player.status().generation)!;
    pass(4);
    const before = player.status();
    const { version } = player.queue();
    player.queueClearUpcoming();
    assertEquals(player.status(), before);
    assert(player.hasSource(source));
    assertEquals(ids(), order.slice(0, 2));
    assertEquals(player.queue().version, version + 1);
    const { randomUpcoming = [], shuffleHistory = [] } = player
      .shuffleSnapshot();
    assertEquals(
      [...randomUpcoming, ...shuffleHistory].filter((id) =>
        !order.slice(0, 2).includes(id)
      ),
      [],
    );
    player.queueClearUpcoming();
    assertEquals(player.queue().version, version + 1, 'nothing left to clear');
    player.cancelSource(source);
    finish();
    // Random draws from what is left; in the other modes the queue is over.
    if (method === 'random') {
      assertEquals(player.status().current?.id, order[0]);
    } else assertEquals(player.status().state, 'stop');
  });
}

Deno.test('Clearing what comes next keeps the shuffled round usable', () => {
  const { player, ids, current } = setup();
  player.queueAdd(songs('A', 'B', 'C', 'D', 'E'));
  player.play();
  player.setShuffle(true);
  player.next();
  const kept = ids().slice(0, 2);
  player.queueClearUpcoming();
  assertEquals(
    player.queueSnapshot().items.map((
      { id, originalPos },
    ) => [id, originalPos]),
    kept.map((id) => [id, id - 1]),
  );
  player.previous();
  assertEquals(current(), kept[0]);
  player.queueAdd(songs('F'));
  player.setShuffle(false);
  assertEquals(ids().slice(-1), [6]);
});

Deno.test('Random with one entry left after clearing repeats it', () => {
  const { player, ids, current, finish } = setup('random');
  player.queueAdd(songs('A', 'B', 'C'));
  player.play();
  player.setShuffle(true);
  player.queueClearUpcoming();
  assertEquals(ids(), [1]);
  finish();
  assertEquals([player.status().state, current()], ['play', 1]);
});

Deno.test('Clearing what comes next without a current song is left to a full clear', () => {
  const { player, ids } = setup();
  player.queueAdd(songs('A', 'B'));
  player.queueClearUpcoming();
  assertEquals(ids(), [1, 2]);
});
