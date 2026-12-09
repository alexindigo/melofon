import { assert, assertEquals, assertThrows } from '@std/assert';
import { createRandomSource } from '../src/random-source.ts';
import {
  fisherYates,
  mixInto,
  orderAfterShuffleOff,
  pickRandom,
  restoreOriginalOrder,
  spreadKey,
  spreadOrder,
} from '../src/shuffle.ts';
import {
  catalogMedia,
  createQueueResolver,
  type QueueEntry,
} from '../src/queue-source.ts';
import type { SongRow } from '../src/library.ts';

function seeded(seed: number) {
  return createRandomSource(function draw() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  });
}

function entry(id: number, artist = 'a', album = 'one'): QueueEntry {
  return {
    ...catalogMedia(
      { id: String(id), artistId: artist, albumId: album } as SongRow,
    ),
    id,
  };
}

Deno.test('integer randomness rejects the biased tail and invalid bounds', () => {
  const draws = [0xffffffff, 7];
  const rng = createRandomSource(() => draws.shift()!);
  assertEquals(rng.int(10), 7);
  assertEquals(draws.length, 0);
  for (const bound of [0, -1, 1.5, 0x100000001, NaN]) {
    assertThrows(() => rng.int(bound), RangeError);
  }
  assertEquals(
    createRandomSource(() => 0xffffffff).int(0x100000000),
    0xffffffff,
  );
  const production = createRandomSource().int(10);
  assert(production >= 0 && production < 10);
});

Deno.test('Fisher-Yates copies a permutation and every item reaches every position', () => {
  const input = [1, 2, 3, 4];
  const positions = input.map(() => new Set<number>());
  for (let seed = 0; seed < 1000; seed++) {
    const result = fisherYates(input, seeded(seed));
    assertEquals([...result].sort(), input);
    result.forEach((value, index) => positions[value - 1].add(index));
  }
  assertEquals(input, [1, 2, 3, 4]);
  for (const position of positions) assertEquals(position.size, 4);
  assertEquals(fisherYates([], seeded(1)), []);
});

Deno.test('spread keys use catalog artist identity, name fallback and unique web entries', async () => {
  assertEquals(spreadKey(entry(1)), { artist: 'artist:a', album: 'album:one' });
  const named = entry(1);
  if (named.facts.kind === 'song') {
    named.facts.song.artistId = null;
    named.facts.song.artistName = 'Mixed CASE';
  }
  assertEquals(spreadKey(named).artist, 'name:mixed case');
  const resolve = createQueueResolver({
    getSong: () => Promise.resolve(null),
    getStation: () => Promise.resolve(null),
  });
  const web = await resolve({ kind: 'url', url: 'http://radio' });
  assert(web);
  assertEquals(spreadKey({ ...web, id: 8 }), {
    artist: 'entry:8',
    album: 'entry:8',
  });
  assertEquals(spreadKey({ ...web, id: 9 }), {
    artist: 'entry:9',
    album: 'entry:9',
  });
});

Deno.test('spreading keeps all occurrences, separates smaller artists and inner albums', () => {
  const entries = [
    entry(1, 'a', 'one'),
    entry(2, 'a', 'one'),
    entry(3, 'a', 'two'),
    entry(4, 'a', 'two'),
    ...Array.from({ length: 5 }, (_, i) => entry(i + 5, 'b')),
    entry(10, 'c'),
    entry(11, 'c'),
  ];
  for (let seed = 0; seed < 100; seed++) {
    const result = spreadOrder(entries, seeded(seed));
    assertEquals(
      result.map((e) => e.id).sort((a, b) => a - b),
      entries.map((e) => e.id),
    );
    for (let i = 1; i < result.length; i++) {
      if (spreadKey(result[i]).artist !== 'artist:b') {
        assert(spreadKey(result[i - 1]).artist !== spreadKey(result[i]).artist);
      }
    }
    const artist = result.filter((e) => spreadKey(e).artist === 'artist:a');
    for (let i = 1; i < artist.length; i++) {
      assert(spreadKey(artist[i - 1]).album !== spreadKey(artist[i]).album);
    }
  }
  const tiedEntries = [entry(1), entry(2), entry(3, 'b'), entry(4, 'b')];
  for (
    const [first, second, int] of [
      ['artist:a', 'artist:b', (n: number) => n === 0x100000000 ? 0 : n - 1],
      ['artist:b', 'artist:a', () => 0],
    ] as const
  ) {
    const ties = spreadOrder(tiedEntries, { int });
    assertEquals(ties.map((e) => spreadKey(e).artist), [
      first,
      second,
      first,
      second,
    ]);
  }
});

Deno.test('mix preserves existing order and avoids artist neighbors including current', () => {
  const existing = [entry(1, 'a'), entry(2, 'b'), entry(3, 'c')];
  const added = [entry(4, 'a')];
  for (let seed = 0; seed < 50; seed++) {
    const result = mixInto(
      existing,
      added,
      'melofon',
      seeded(seed),
      entry(0, 'a'),
    );
    assertEquals(result.filter((e) => e.id < 4), existing);
    const at = result.findIndex((e) => e.id === 4);
    assert(at > 1);
  }
  assertEquals(mixInto(existing, added, 'random', seeded(1)), [
    ...existing,
    ...added,
  ]);
  assertEquals(mixInto([], added, 'melofon', seeded(1)), added);
  assertEquals(
    mixInto([existing[0]], added, 'melofon', { int: (n) => n - 1 }, entry(0)),
    [existing[0], ...added],
  );
  const mixed = mixInto(
    existing,
    [entry(4), entry(5)],
    'preshuffle',
    seeded(1),
  );
  assertEquals(mixed.filter((e) => e.id < 4), existing);
  assertEquals(mixed.length, 5);
});

Deno.test('mixing 4096 entries into 4096 preserves order and places every entry without artist collisions', () => {
  const existing = Array.from(
    { length: 4096 },
    (_, i) => entry(i, String(i % 32)),
  );
  const added = Array.from(
    { length: 4096 },
    (_, i) => entry(4096 + i, String(i % 32)),
  );
  const preshuffled = mixInto(existing, added, 'preshuffle', seeded(3));
  assertEquals(preshuffled.filter((e) => e.id < 4096), existing);
  const additions = preshuffled.filter((e) => e.id >= 4096);
  assertEquals(additions.length, added.length);
  assert(
    fisherYates(added, seeded(3)).every((entry, i) => entry === additions[i]),
    'preshuffle merge preserves the shuffled additions in that order',
  );

  const mixed = mixInto(existing, added, 'melofon', seeded(3));
  assertEquals(mixed.filter((e) => e.id < 4096), existing);
  assertEquals(
    mixed.filter((e) => e.id >= 4096).sort((a, b) => a.id - b.id),
    added,
  );
  const artists = mixed.map((e) => spreadKey(e).artist);
  assert(artists.every((artist, i) => artist !== artists[i - 1]));
});

Deno.test('mixing one A into A, B, C can relocate it out of a conflicting gap', () => {
  const [a, b, c, newA] = [
    entry(1, 'a'),
    entry(2, 'b'),
    entry(3, 'c'),
    entry(4, 'a'),
  ];
  assertEquals(mixInto([a, b, c], [newA], 'melofon', { int: () => 0 }), [
    a,
    b,
    newA,
    c,
  ]);
});

Deno.test('shuffle off keeps played prefix, then original successors, then earlier unplayed', () => {
  const original = [1, 2, 3, 4, 5].map((id) => ({ id }));
  const positions = new Map(original.map((e, i) => [e.id, i]));
  const shuffled = [
    original[3],
    original[1],
    original[4],
    original[0],
    original[2],
  ];
  assertEquals(orderAfterShuffleOff(shuffled, 1, positions).map((e) => e.id), [
    4,
    2,
    3,
    5,
    1,
  ]);
  assertEquals(orderAfterShuffleOff(shuffled, null, positions), original);
  assertEquals(
    restoreOriginalOrder([...shuffled, { id: 7 }, { id: 6 }], positions),
    [...original, { id: 7 }, { id: 6 }],
  );
});

Deno.test('shuffle-off puts already-played occurrences ahead of the current entry even after Previous', () => {
  const list = [1, 2, 3, 4, 5].map((id) => ({ id }));
  const originalPos = new Map(list.map(({ id }, index) => [id, index]));
  assertEquals(
    orderAfterShuffleOff(list, 1, originalPos, [1, 2, 3]).map(({ id }) => id),
    [1, 3, 2, 4, 5],
  );
});

Deno.test('Random follows Navidrome next-on-current, handles singleton and empty pool', () => {
  const pool = [1, 2, 3].map((id) => ({ id }));
  assertEquals(pickRandom(pool, 1, { int: () => 0 }), pool[1]);
  assertEquals(pickRandom(pool, 3, { int: () => 2 }), pool[0]);
  for (let seed = 0; seed < 100; seed++) {
    assert(pickRandom(pool, 2, seeded(seed))?.id !== 2);
  }
  assertEquals(pickRandom([pool[0]], 1, seeded(1)), pool[0]);
  assertEquals(pickRandom([], undefined, seeded(1)), undefined);
});
