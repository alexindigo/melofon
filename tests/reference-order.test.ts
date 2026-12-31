// Looking for an answer and ordering it are two steps. Between them the answer
// may arrive.
import { assertEquals } from '@std/assert';
import { needsAnswer } from '../src/store/reference.ts';
import type { ReferenceName } from '../src/reference-types.ts';
import { openStore } from '../src/store/index.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { rawSql } from '../src/store/testing.ts';

const names: ReferenceName[] = ['artist.biography', 'artist.similar'];

Deno.test('reference: a source is asked if one of its answers is missing or too old', () => {
  const answered = (at: number, name = names[0], plugin = 'one') => ({
    name,
    plugin,
    fetchedAtMs: at,
  });
  const both = (at: number) => names.map((name) => answered(at, name));
  assertEquals(needsAnswer([], 'one', names, 10), true);
  assertEquals(needsAnswer(both(10), 'one', names, 10), false);
  assertEquals(needsAnswer(both(9), 'one', names, 10), true);
  assertEquals(needsAnswer([answered(10)], 'one', names, 10), true);
  assertEquals(needsAnswer([answered(10)], 'one', [names[0]], 10), false);
  assertEquals(needsAnswer(both(10), 'two', names, 10), true);
  assertEquals(needsAnswer([], 'one', [], 10), false);
});

Deno.test('reference: whoever saw nothing while the answer was being stored orders nothing', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-reference-order-' });
  const store = await openStore(dir);
  try {
    await store.openViews();
    const job = {
      plugin: 'one',
      entityType: 'artist' as const,
      entityId: 'artist',
      factsHash: 'facts',
      mode: 'all' as const,
      names,
    };
    const jobs = () =>
      rawSql(store).all<{ state: string }>('SELECT state FROM lookup_jobs');
    const order = () =>
      store.lookups.enqueueReference('artist', 'artist', [job], 1000);
    assertEquals((await order()).length, 1);
    assertEquals(await order(), [], 'it is on its way');
    const claimed = (await store.lookups.claimNext('one'))!;

    // The source has answered, and storing it is stuck.
    const { promise, resolve } = Promise.withResolvers<void>();
    const slot = engineForTesting(store).exclusive(() => promise);
    const stored = store.reference.put('artist', 'artist', 'one', names, {
      'artist.biography': { text: 'Words' },
    }, 2000);
    const seen = await store.reference.get('artist', 'artist');
    assertEquals(needsAnswer(seen, 'one', names, 1000), true);
    resolve();
    await slot;
    await stored;
    await store.lookups.finish(claimed.id, { state: 'done' });

    // The order is based on what was seen before.
    assertEquals(await order(), []);
    assertEquals((await jobs()).map(({ state }) => state), ['done']);
    // An answer from before the cutoff does not count.
    assertEquals(
      (await store.lookups.enqueueReference('artist', 'artist', [job], 3000))
        .length,
      1,
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
