import { assertEquals } from '@std/assert';
import { createPager, createRead } from '../web/src/client/collection-reads.ts';
import { createState } from '../web/src/client/state.ts';
import { playbackFixture } from './helpers/web-playback.ts';

Deno.test('resource functional updates retain busy/error state and do not start requests', async () => {
  const f = playbackFixture();
  const read = createRead<number>(createState, f.api, () => () => {});
  await read.start(() => Promise.resolve(1));
  const held = Promise.withResolvers<number>();
  const pending = read.run(() => held.promise);
  read.updateData((value) => value + 2);
  assertEquals(read.state, { data: 3, busy: true, error: null });
  held.reject(new Error('failed'));
  await pending;
  const error = read.state.error;
  read.updateData((value) => value + 1);
  assertEquals(read.state, { data: 4, busy: false, error });
  read.dispose();
  read.updateData(() => 99);
  assertEquals(read.state.data, null);
  assertEquals(f.calls, []);
});

Deno.test('pager reconciles at publication, including append captured before a point update', async () => {
  const f = playbackFixture();
  let newest = 0;
  const pager = createPager<number>(createState, f.api, () => () => {}, {
    reconcile: (page) => ({
      ...page,
      items: page.items.map((n) => Math.max(n, newest)),
    }),
  });
  const held = Promise.withResolvers<
    { items: number[]; offset: number; total: number }
  >();
  await pager.start((offset) =>
    offset ? held.promise : Promise.resolve({ items: [1], offset: 0, total: 2 })
  );
  const more = pager.more();
  newest = 3;
  pager.updateData((page) => ({ ...page, items: [3] }));
  held.resolve({ items: [2], offset: 1, total: 2 });
  await more;
  assertEquals(pager.state.data, { items: [3, 3], offset: 0, total: 2 });
  pager.dispose();
});
