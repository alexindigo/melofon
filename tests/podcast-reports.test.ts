import { assertEquals, assertRejects } from '@std/assert';
import { createPodcastReports } from '../src/podcast-reports.ts';
import { playbackClock } from './helpers/local-playback.ts';
import type { SessionsEnded } from '../src/sessions.ts';
import { createNotify } from '../src/notify.ts';

function fixture(state?: Parameters<typeof createPodcastReports>[0]['state']) {
  const writes: { userId: string; episodeId: string; positionMs: number }[] =
    [];
  const clock = playbackClock(), notify = createNotify();
  let end!: (event: SessionsEnded) => void;
  let fail = false;
  let hold: Promise<void> | undefined;
  const owner = createPodcastReports({
    progress: {
      async patch(userId, episodeId, patch) {
        writes.push({ userId, episodeId, positionMs: patch.positionMs });
        await hold;
        if (fail) throw new Error('write refused');
      },
    },
    clock: { now: clock.now, schedule: (fn, ms) => clock.after(ms, fn) },
    sessions: {
      onSessionsEnded(fn) {
        end = fn;
        return () => {};
      },
    },
    notify,
    state,
  });
  const report = {
    userId: 'one',
    client: 'phone',
    episodeId: 'episode-one',
    state: 'playing' as const,
    positionMs: 1000,
    durationMs: 120000,
    playbackRate: 1,
    ignoreScrobble: false,
  };
  return {
    owner,
    report,
    writes,
    clock,
    notify,
    end: (userId: string) => end({ userId, sessionIds: ['session'] }),
    fail(value: boolean) {
      fail = value;
    },
    hold(value?: Promise<void>) {
      hold = value;
    },
  };
}

Deno.test('podcast report memory: starting participates, duplicates coalesce, identities stay separate', async () => {
  const f = fixture();
  try {
    await f.owner.report({ ...f.report, state: 'starting' });
    await f.owner.report(f.report);
    assertEquals(f.writes, []);
    await f.owner.report({ ...f.report, positionMs: 2000 });
    await f.owner.report({ ...f.report, positionMs: 2000, state: 'paused' });
    assertEquals(f.writes.length, 1);
    await f.owner.report({ ...f.report, client: 'other' });
    await f.owner.report({ ...f.report, userId: 'two' });
    await f.owner.report({ ...f.report, episodeId: 'episode-two' });
    assertEquals(f.writes.length, 4);
    await f.owner.report({
      ...f.report,
      ignoreScrobble: true,
      positionMs: 9000,
    });
    assertEquals(f.writes.length, 4);
  } finally {
    await f.owner.close();
  }
});

Deno.test('podcast report memory uses configured report expiry and joins a held settings read on close', async () => {
  const keys: string[] = [];
  const f = fixture({
    getTyped(key) {
      keys.push(key);
      return Promise.resolve(1);
    },
  });
  try {
    await f.owner.report({ ...f.report, state: 'paused' });
    f.clock.tick(60001);
    await f.owner.report({ ...f.report, state: 'paused' });
    assertEquals(f.writes.length, 2);
    assertEquals(keys, [
      'playback.pausedSessionMinutes',
      'playback.pausedSessionMinutes',
    ]);
  } finally {
    await f.owner.close();
  }
  const gate = Promise.withResolvers<number>();
  const held = fixture({ getTyped: () => gate.promise });
  const write = held.owner.report(held.report);
  let closed = false;
  const close = held.owner.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  assertEquals(closed, false);
  gate.resolve(1);
  await Promise.all([write, close]);
  assertEquals(held.writes.length, 1);
  held.clock.tick(3600000);
});

for (const cause of ['session end', 'user removal'] as const) {
  Deno.test(`podcast report memory: ${cause} during a settings read cannot repopulate retired records`, async () => {
    const gate = Promise.withResolvers<number>();
    const entered = Promise.withResolvers<void>();
    const f = fixture({
      getTyped() {
        entered.resolve();
        return gate.promise;
      },
    });
    const write = f.owner.report(f.report);
    try {
      assertEquals(
        f.writes.length,
        1,
        'expiry-policy I/O cannot delay shared-place admission',
      );
      await entered.promise;
      if (cause === 'session end') f.end('one');
      else f.notify.emit(['users'], { users: ['one'] }, 'admins');
      gate.resolve(30);
      await write;
      await f.owner.report(f.report);
      assertEquals(
        f.writes.length,
        2,
        'the retired report cannot suppress a new report',
      );
    } finally {
      gate.resolve(30);
      await write;
      await f.owner.close();
    }
  });
}

Deno.test('podcast report memory: duplicate inflight receipt, failed write retry and joined shutdown', async () => {
  const f = fixture(), gate = Promise.withResolvers<void>();
  f.hold(gate.promise);
  const first = f.owner.report(f.report), duplicate = f.owner.report(f.report);
  assertEquals(f.writes.length, 1);
  let closed = false;
  const close = f.owner.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  assertEquals(closed, false);
  gate.resolve();
  await Promise.all([first, duplicate, close]);
  await assertRejects(() => f.owner.report(f.report), Error);
  const other = fixture();
  try {
    other.fail(true);
    await assertRejects(
      () => other.owner.report(other.report),
      Error,
      'write refused',
    );
    other.fail(false);
    await other.owner.report(other.report);
    assertEquals(other.writes.length, 2);
  } finally {
    await other.owner.close();
  }
});

Deno.test('podcast report memory: expiry, session end and user removal retire only their own records', async () => {
  const f = fixture();
  try {
    await f.owner.report(f.report);
    await f.owner.report({ ...f.report, userId: 'two' });
    f.end('one');
    await f.owner.report(f.report);
    await f.owner.report({ ...f.report, userId: 'two' });
    assertEquals(f.writes.length, 3);
    f.notify.emit(['users'], { users: ['one'] }, 'admins');
    await f.owner.report(f.report);
    assertEquals(f.writes.length, 4);
    f.clock.tick(32 * 60000);
    await f.owner.report(f.report);
    assertEquals(f.writes.length, 5);
  } finally {
    await f.owner.close();
  }
});
