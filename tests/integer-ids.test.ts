import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from '@std/assert';
import { allocateIntegerIds, INTEGER_IDS_PREFIX } from '../src/integer-ids.ts';
import { createHatData } from '../src/hat-data.ts';
import { openStore } from '../src/store/index.ts';
import { engineForTesting } from '../src/store/engine.ts';

const candidates = [
  { id: '00000001000000000000000000000000', preferred: 1 },
  { id: '80000001000000000000000000000000', preferred: 1 },
  { id: 'legacy', preferred: 2 },
];

Deno.test('integer allocation reserves ambiguous legacy IDs before sorted overflow', () => {
  const first = allocateIntegerIds(null, candidates, 7);
  assertEquals(first.ids, {
    [candidates[0].id]: 0,
    [candidates[1].id]: 3,
    legacy: 2,
  });
  assertEquals(allocateIntegerIds(null, [...candidates].reverse(), 7), first);
  const removed = allocateIntegerIds(first.state, [candidates[2]], 7);
  assertEquals(removed.ids, { legacy: 2 });
  assertEquals(removed.state, first.state);
  const later = allocateIntegerIds(removed.state, [
    ...candidates,
    { id: 'new', preferred: 2 },
  ], 7);
  assertEquals(later.ids.legacy, 2);
  assertEquals(later.ids.new, 4);
  assertEquals(later.ids[candidates[0].id], 0);
  assertEquals(later.ids[candidates[1].id], 3);
  assertEquals(
    allocateIntegerIds(first.state, candidates, 7).state,
    first.state,
  );
  // Plain maps safely include object-property spellings and are fresh values.
  const special = allocateIntegerIds(
    null,
    [{ id: '__proto__', preferred: 0 }],
    1,
  );
  assertEquals(Object.getPrototypeOf(special.ids), Object.prototype);
  assertEquals(special.ids.__proto__, 0);
  first.ids.legacy = 6;
  assertEquals(allocateIntegerIds(first.state, candidates, 7).ids.legacy, 2);
});

Deno.test('integer allocation validates inputs, persisted state and real exhaustion', () => {
  for (const maximum of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assertThrows(() => allocateIntegerIds(null, [], maximum));
  }
  for (
    const batch of [
      [{ id: '', preferred: 0 }],
      [{ id: 'a\0b', preferred: 0 }],
      [{ id: 'a', preferred: -1 }],
      [{ id: 'a', preferred: 4 }],
      [{ id: 'a', preferred: 0.5 }],
      [{ id: 'a', preferred: 0 }, { id: 'a', preferred: 1 }],
    ]
  ) assertThrows(() => allocateIntegerIds(null, batch, 3));
  const good = allocateIntegerIds(null, [{ id: 'a', preferred: 1 }], 3).state;
  for (
    const bad of [
      {},
      { ...good, version: 2 },
      { ...good, maximum: 4 },
      { ...good, reserved: [1, 1] },
      { ...good, reserved: [4] },
      { ...good, reserved: [] },
      { ...good, entries: [['a', 1], ['a', 2]], reserved: [1, 2] },
      { ...good, entries: [['a', 1], ['b', 1]] },
      { ...good, entries: [['a', '1']] },
    ]
  ) assertThrows(() => allocateIntegerIds(bad, [], 3));
  assertThrows(
    () => allocateIntegerIds(null, candidates.slice(0, 2), 1),
    Error,
    'exhausted',
  );
  assertEquals(good.entries, [['a', 1]]);
});

Deno.test('hat integer IDs publish atomically, isolate hats/namespaces and survive reopen', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-integer-ids-' });
  let store = await openStore(dir);
  try {
    // Independent service factories must serialize at the store, not a local tail.
    let one = createHatData(store, {})('one');
    const two = createHatData(store, {})('one');
    const [forward, reverse] = await Promise.all([
      one.integerIds('track', candidates, 7),
      two.integerIds('track', [...candidates].reverse(), 7),
    ]);
    assertEquals(forward, reverse);
    assertNotEquals(forward[candidates[0].id], forward[candidates[1].id]);
    assertEquals(await one.integerIds('album', [candidates[0]], 7), {
      [candidates[0].id]: 1,
    });
    assertEquals(
      await createHatData(store, {})('two').integerIds(
        'track',
        [candidates[0]],
        7,
      ),
      { [candidates[0].id]: 1 },
    );
    assertEquals(await one.list(), []);
    const key = `${INTEGER_IDS_PREFIX}track`;
    for (const scope of [undefined, { userId: 'someone' }]) {
      await assertRejects(() => one.get(key, scope));
      await assertRejects(() =>
        one.put(key, { kind: 'data', value: null }, scope)
      );
      await assertRejects(() => one.remove(key, scope));
    }
    await one.put('ordinary', { kind: 'data', value: true });
    assertEquals(await one.list(), [{ key: 'ordinary', kind: 'data' }]);
    for (const namespace of ['', 'bad\0namespace']) {
      await assertRejects(() => one.integerIds(namespace, [], 7));
    }
    await assertRejects(() => one.integerIds('track', [], 8));
    await store.close();
    store = await openStore(dir);
    one = createHatData(store, {})('one');
    for (const [id, wire] of Object.entries(forward)) {
      assertEquals(await one.integerIdOwner('track', wire), id);
    }
    assertEquals(await one.integerIdOwner('track', 1), null);
    assertEquals(await one.integerIdOwner('album', 1), candidates[0].id);
    assertEquals(
      await createHatData(store, {})('two').integerIdOwner('track', 1),
      candidates[0].id,
    );
    assertEquals(await one.integerIds('track', [], 7), {});
    assertEquals(await one.integerIds('track', candidates, 7), forward);
    const before = await store.hatData.get('one', '', key);
    await assertRejects(() =>
      one.integerIds('tiny', candidates.slice(0, 2), 1)
    );
    assertEquals(
      await store.hatData.get('one', '', `${INTEGER_IDS_PREFIX}tiny`),
      null,
    );
    // Corrupt internal records through the core testing boundary, never the hat.
    for (
      const payload of [
        'null',
        '{}',
        '{',
        JSON.stringify({ version: 1, maximum: 7, entries: [], reserved: [8] }),
      ]
    ) {
      await store.hatData.put({ ...before!, payload });
      await assertRejects(() => one.integerIds('track', candidates, 7));
      assertEquals((await store.hatData.get('one', '', key))!.payload, payload);
    }
    await store.hatData.put({ ...before!, kind: 'credential' });
    await assertRejects(() => one.integerIds('track', candidates, 7));
    await store.hatData.put(before!);
    assertEquals(await one.integerIds('track', candidates, 7), forward);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('hat integer IDs which are known are told while a write is stuck, and new ones once', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-integer-ids-held-' });
  const store = await openStore(dir);
  try {
    await store.openViews();
    const data = createHatData(store, {})('one');
    const ask = (id: string) =>
      data.integerIds('folder', [{ id, preferred: 5 }], 7);
    assertEquals(await ask('a'), { a: 5 });
    const { promise, resolve } = Promise.withResolvers<void>();
    const slot = engineForTesting(store).exclusive(() => promise);
    assertEquals(await ask('a'), { a: 5 });
    assertEquals(await data.integerIdOwner('folder', 5), 'a');
    let isNewKnown = false;
    const both = Promise.all([ask('b'), ask('b'), ask('c')]).then((ids) => {
      isNewKnown = true;
      return ids;
    });
    // A number counts only once it is stored.
    await new Promise((done) => setTimeout(done, 20));
    assertEquals(isNewKnown, false);
    resolve();
    await slot;
    assertEquals(await both, [{ b: 0 }, { b: 0 }, { c: 1 }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
