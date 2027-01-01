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
  first.resolve();
  await assertRejects(() => a, Error, 'failed');
  await b;
  assertEquals(log, ['a', 'a ends', 'b']);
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

Deno.test('a turn is taken while somebody runs or waits', async () => {
  const turn = createTurn();
  assertEquals(turn.taken, false);
  const go = Promise.withResolvers<void>();
  const first = turn.run(() => go.promise);
  const second = turn.run(() => Promise.resolve(turn.taken));
  assertEquals(turn.taken, true);
  go.resolve();
  await first;
  assertEquals(await second, true);
  assertEquals(turn.taken, false);
  // Also after work that failed.
  await turn.run(() => Promise.reject(new Error('no'))).catch(() => {});
  assertEquals(turn.taken, false);
});
