import { assertEquals } from '@std/assert';
import { createJobQueue, timerDelay } from '../src/lookups/queue.ts';
import { eventually } from './helpers/lookup.ts';
import { queueClock } from './helpers/queue-clock.ts';

/** Lets every continuation which needs no further event run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const time = queueClock();
  const jobs: { id: string; dueMs: number }[] = [];
  const ran: string[] = [];
  const errors: unknown[] = [];
  let claims = 0;
  const hooks = {
    available: true,
    claim: () => Promise.resolve(),
    execute: (_id: string) => Promise.resolve(),
  };
  const queue = createJobQueue<string>({
    ready: () => Promise.resolve(),
    available: () => hooks.available,
    async claim(nowMs) {
      claims++;
      const index = jobs.findIndex((job) => job.dueMs <= nowMs);
      const [job] = index < 0 ? [] : jobs.splice(index, 1);
      await hooks.claim();
      return job?.id ?? null;
    },
    nextDue: () =>
      Promise.resolve(
        jobs.length ? Math.min(...jobs.map((job) => job.dueMs)) : null,
      ),
    async execute(id) {
      ran.push(id);
      await hooks.execute(id);
    },
    failed: (error) => errors.push(error),
    clock: time.clock,
  });
  const add = (id: string, delayMs = 0) =>
    jobs.push({ id, dueMs: time.clock.now() + delayMs });
  return { time, jobs, ran, errors, hooks, queue, add, claims: () => claims };
}

Deno.test('a woken queue runs its jobs one at a time in order, then rests without a timer', async () => {
  const t = setup();
  const release = Promise.withResolvers<void>();
  t.hooks.execute = () => release.promise;
  for (const id of ['a', 'b', 'c']) t.add(id);
  t.queue.wake();
  t.queue.wake();
  await settle();
  assertEquals(t.ran, ['a'], 'the next job waits for the running one');
  release.resolve();
  await eventually(() => t.ran.length === 3);
  await settle();
  assertEquals(t.ran, ['a', 'b', 'c']);
  assertEquals(t.time.delays(), []);
  const claims = t.claims();
  t.time.advance(86400000);
  await settle();
  assertEquals(t.claims(), claims, 'an idle queue asks for nothing');
});

Deno.test('one timer waits for the earliest job which may not run yet', async () => {
  const t = setup();
  t.add('late', 5000);
  t.add('early', 1000);
  t.queue.wake();
  await settle();
  assertEquals([t.ran, t.time.delays()], [[], [1000]]);
  t.time.advance(999);
  await settle();
  assertEquals(t.ran, []);
  t.time.advance(1);
  await settle();
  assertEquals([t.ran, t.time.delays()], [['early'], [4000]]);
  t.add('new');
  t.queue.wake();
  await settle();
  assertEquals([t.ran, t.time.delays()], [['early', 'new'], [4000]]);
  t.time.advance(4000);
  await settle();
  assertEquals([t.ran, t.time.delays()], [['early', 'new', 'late'], []]);
});

Deno.test('work added while a claim comes back empty is claimed next', async () => {
  const t = setup();
  const claiming = Promise.withResolvers<void>();
  t.hooks.claim = () => claiming.promise;
  t.queue.wake();
  await settle();
  t.add('added');
  t.queue.wake();
  claiming.resolve();
  await settle();
  assertEquals(t.ran, ['added']);
});

Deno.test('an unavailable source keeps its work and no timer until it is back', async () => {
  const t = setup();
  t.add('due later', 1000);
  t.queue.wake();
  await settle();
  t.hooks.available = false;
  t.queue.wake();
  assertEquals(t.time.delays(), []);
  t.time.advance(1000);
  const claims = t.claims();
  t.queue.wake();
  await settle();
  assertEquals([t.claims(), t.ran], [claims, []]);
  t.hooks.available = true;
  t.queue.wake();
  await settle();
  assertEquals(t.ran, ['due later']);
});

Deno.test('a failed claim is reported and tried again by the timer', async () => {
  const t = setup();
  const failure = new Error('database is not answering');
  t.hooks.claim = () => Promise.reject(failure);
  t.queue.wake();
  await settle();
  assertEquals(t.errors, [failure]);
  t.hooks.claim = () => Promise.resolve();
  t.add('waiting');
  t.time.advance(t.time.delays()[0]);
  await settle();
  assertEquals([t.ran, t.time.delays()], [['waiting'], []]);
});

Deno.test('closing cancels the timer, joins the running job and claims nothing more', async () => {
  const waiting = setup();
  waiting.add('due later', 1000);
  waiting.queue.wake();
  await settle();
  await waiting.queue.close();
  assertEquals(waiting.time.delays(), []);
  waiting.queue.wake();
  waiting.time.advance(1000);
  await settle();
  assertEquals(waiting.ran, []);

  const running = setup();
  const release = Promise.withResolvers<void>();
  running.hooks.execute = () => release.promise;
  running.add('running');
  running.add('next');
  running.queue.wake();
  await settle();
  let closed = false;
  const closing = running.queue.close().then(() => closed = true);
  running.queue.wake();
  await settle();
  assertEquals(closed, false);
  release.resolve();
  await closing;
  await settle();
  assertEquals([running.ran, running.time.delays()], [['running'], []]);
});

Deno.test('a timer delay is never negative, zero or longer than a timer can hold', () => {
  assertEquals(timerDelay(1500, 1000), 500);
  assertEquals(timerDelay(1000, 1000), 1);
  assertEquals(timerDelay(0, 1000), 1);
  assertEquals(timerDelay(1e15, 0), 2147483647);
});
