import { assertEquals, assertRejects } from '@std/assert';
import { createTurn } from '../src/turn.ts';

Deno.test('turns run one at a time, in order, whatever earlier work did', async () => {
  const turn = createTurn();
  const log: string[] = [];
  const first = Promise.withResolvers<void>();
  const a = turn.run(async () => {
    log.push('a');
    await first.promise;
    log.push('a ends');
    throw new Error('failed');
  });
  const b = turn.run(() => Promise.resolve(log.push('b')));
  assertEquals(turn.tryRun(() => Promise.resolve()), undefined);
  first.resolve();
  await assertRejects(() => a, Error, 'failed');
  await b;
  assertEquals(log, ['a', 'a ends', 'b']);
  assertEquals(await turn.tryRun(() => Promise.resolve('free')), 'free');
});

Deno.test('who stops waiting leaves at once and never runs', async () => {
  const turn = createTurn();
  const first = Promise.withResolvers<void>();
  const running = turn.run(() => first.promise);
  const abort = new AbortController();
  let ran = false;
  const waiting = turn.run(() => {
    ran = true;
    return Promise.resolve();
  }, abort.signal);
  abort.abort(new Error('stopped'));
  await assertRejects(() => waiting, Error, 'stopped');
  first.resolve();
  await running;
  assertEquals(await turn.run(() => Promise.resolve('next')), 'next');
  assertEquals(ran, false);
});

Deno.test('a signal does not end work that has begun', async () => {
  const turn = createTurn();
  const abort = new AbortController();
  const go = Promise.withResolvers<void>();
  const work = turn.run(async () => {
    abort.abort();
    await go.promise;
    return 'done';
  }, abort.signal);
  go.resolve();
  assertEquals(await work, 'done');
});
