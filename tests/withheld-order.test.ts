import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { createPlayer, planRestore, type Player } from '../src/player.ts';
import { createRandomSource } from '../src/random-source.ts';
import { catalogMedia } from '../src/queue-source.ts';
import type { SongRow } from '../src/library.ts';
import { songResolver, stopped } from './helpers/queue.ts';

function song(id: string): SongRow {
  return {
    id,
    title: id,
    artistId: id,
    albumId: id,
    durationMs: 180_000,
  } as SongRow;
}

function player(method: 'melofon' | 'preshuffle' | 'random') {
  let seed = 121;
  return createPlayer({
    rng: createRandomSource(() =>
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    ),
    shuffleSettings: { method, reshuffleOnAdd: false },
  });
}

function savedState(source: Player) {
  return {
    ...stopped,
    ...source.placeSnapshot(),
    ...source.shuffleSnapshot(),
    shuffle: source.status().shuffle,
    updatedAtMs: 0,
  };
}

async function restore(
  source: Player,
  method: 'melofon' | 'preshuffle' | 'random',
  unknown = new Set<number>(),
) {
  const queue = source.queueSnapshot();
  const missingSongs = new Set(
    queue.items.filter(({ id }) => unknown.has(id)).map(({ reference }) => {
      assert(reference.kind === 'song');
      return reference.id;
    }),
  );
  const snapshot = await planRestore({
    queue,
    saved: savedState(source),
    resolve: songResolver((id) =>
      Promise.resolve(missingSongs.has(id) ? null : song(id))
    ),
    nowMs: 0,
    maxAgeMs: 0,
    selectedOutputPresent: false,
    scanned: false,
  });
  assert(snapshot);
  const result = player(method);
  result.restore(snapshot);
  return result;
}

function returnAll(target: Player) {
  const found = target.withheldEntries().map(({ id, reference }) => {
    assert(reference.kind === 'song');
    return { ...catalogMedia(song(reference.id)), id };
  });
  target.returnWithheld(found);
}

function history(target: Player) {
  const { shuffleHistory, shuffleHistoryCursor } = target.shuffleSnapshot();
  return [shuffleHistory, shuffleHistoryCursor];
}

for (const method of ['melofon', 'preshuffle', 'random'] as const) {
  for (
    const history of [
      'never',
      'shuffled',
      'shuffled with history',
      'off',
      'off with moves',
    ] as const
  ) {
    for (const missing of ['before', 'current', 'after', 'all'] as const) {
      for (const switchOff of [false, true, 'planned'] as const) {
        Deno.test(`withheld order: ${method}, ${history}, ${missing}, off while held=${switchOff}`, async () => {
          const source = player(method);
          // Two separate occurrences of a: references are not occurrence identity.
          source.queueAdd(['a', 'b', 'c', 'a', 'd', 'e'].map(song));
          if (history !== 'never') source.setShuffle(true);
          source.play(2);
          if (history === 'shuffled with history') {
            source.next();
            source.next();
            source.previous();
          }
          if (history === 'off' || history === 'off with moves') {
            source.setShuffle(false);
          }
          if (history === 'off with moves') {
            source.queueMove(1, 4);
            source.queueMove(6, 0);
          }
          source.pause();
          const saved = source.queueSnapshot();
          if (method === 'melofon' && history === 'off') {
            assertNotEquals(
              saved.items.map(({ id }) => id),
              saved.items.toSorted((a, b) => a.originalPos! - b.originalPos!)
                .map(({ id }) => id),
              'shuffle-off without manual moves must exercise a saved round different from original order',
            );
          }
          const at = source.placeSnapshot().currentIndex!;
          const id = missing === 'before'
            ? saved.items[0].id
            : missing === 'current'
            ? saved.items[at].id
            : saved.items.at(-1)!.id;
          const unknown = new Set(
            missing === 'all' ? saved.items.map(({ id }) => id) : [id],
          );
          const baseline = await restore(source, method);
          const held = await restore(source, method, unknown);
          if (switchOff === 'planned') {
            const baselineChange = baseline.planQueueAddition([], {
              shuffle: false,
            });
            const heldChange = held.planQueueAddition([], { shuffle: false });
            const visible = new Set(held.queue().items.map(({ id }) => id));
            assertEquals(
              heldChange.items.map(({ id }) => id),
              baselineChange.items.filter(({ id }) => visible.has(id))
                .map(({ id }) => id),
              'the planned visible order must project the same complete transition',
            );
            baselineChange.commit([]);
            heldChange.commit([]);
          } else if (switchOff) {
            baseline.setShuffle(false);
            held.setShuffle(false);
          }
          assertEquals(
            held.queueSnapshot().items,
            baseline.queueSnapshot().items,
            'a save during withholding must match the ordinary restore',
          );
          // A second process must retain both orders too.
          const restarted = await restore(held, method, unknown);
          returnAll(held);
          returnAll(restarted);
          for (const actual of [held, restarted]) {
            assertEquals(
              actual.queueSnapshot().items,
              baseline.queueSnapshot().items,
              'returned occurrences must keep their saved order and metadata',
            );
            actual.setShuffle(false);
          }
          baseline.setShuffle(false);
          assertEquals(
            held.queueSnapshot().items,
            baseline.queueSnapshot().items,
          );
          assertEquals(
            restarted.queueSnapshot().items,
            baseline.queueSnapshot().items,
          );
        });
      }
    }
  }
}

Deno.test('a planned replacement with shuffle off does not retain withheld entries', async () => {
  const source = player('melofon');
  source.queueAdd(['a', 'b', 'c'].map(song));
  source.setShuffle(true);
  source.play(1);
  source.pause();
  const held = await restore(source, 'melofon', new Set([1, 2, 3]));
  const media = [catalogMedia(song('replacement'))];
  const change = held.planQueueAddition(media, { clear: true, shuffle: false });
  assertEquals(change.items.map(({ id }) => id), [4]);
  change.commit(media);
  assertEquals(held.queue().items.map(({ id }) => id), [4]);
  assertEquals(held.withheldEntries(), []);
});

for (const method of ['melofon', 'preshuffle', 'random'] as const) {
  Deno.test(`partial returns keep both orders, bookmark and shuffle history: ${method}`, async () => {
    const source = player(method);
    source.queueAdd(['a', 'b', 'c', 'd', 'e'].map(song));
    source.setShuffle(true);
    source.play(1);
    source.next();
    source.previous();
    source.pause();
    const baseline = await restore(source, method);
    const current =
      source.queueSnapshot().items[source.placeSnapshot().currentIndex!].id;
    const unknown = new Set(source.queue().items.map(({ id }) => id));
    const partial = await restore(source, method, unknown);
    const all = partial.withheldEntries().map(({ id, reference }) => {
      assert(reference.kind === 'song');
      return { ...catalogMedia(song(reference.id)), id };
    });
    partial.returnWithheld(all.filter(({ id }) => id === current), false);
    assertEquals(partial.placeSnapshot(), baseline.placeSnapshot());
    assertEquals(history(partial), history(baseline));
    assertEquals(partial.queueSnapshot().items, baseline.queueSnapshot().items);
    const remaining = new Set([...unknown].filter((id) => id !== current));
    const restarted = await restore(partial, method, remaining);
    for (const target of [partial, restarted]) {
      for (const entry of all.filter(({ id }) => id !== current)) {
        target.returnWithheld([entry], false);
        assertEquals(
          target.queueSnapshot().items,
          baseline.queueSnapshot().items,
        );
        assertEquals(target.placeSnapshot(), baseline.placeSnapshot());
        assertEquals(history(target), history(baseline));
      }
      assertEquals(target.withheldEntries(), []);
      target.setShuffle(false);
    }
    baseline.setShuffle(false);
    for (const target of [partial, restarted]) {
      assertEquals(
        target.queueSnapshot().items,
        baseline.queueSnapshot().items,
      );
    }
  });
}
