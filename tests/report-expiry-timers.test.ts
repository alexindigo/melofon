import { assertEquals } from '@std/assert';
import { createPlaybackReports } from '../src/playback-reports.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createNowPlayingStore } from '../src/store/nowplaying.ts';
import type { Store } from '../src/store/index.ts';
import type { State } from '../src/state.ts';
import type { SongRow } from '../src/library.ts';
import { createNotify } from '../src/notify.ts';
import { domainFixture } from './helpers/store.ts';
import { queueClock } from './helpers/queue-clock.ts';
import { waitForBrowser } from './helpers/browser-wait.ts';

async function fixture() {
  let statements = 0;
  const db = await domainFixture((engine) =>
    createNowPlayingStore({
      ...engine,
      exclusive: (work) =>
        engine.exclusive((q) =>
          work({
            ...q,
            run: (sql) => {
              statements++;
              return q.run(sql);
            },
            all: (sql, values) => {
              statements++;
              return q.all(sql, values);
            },
          })
        ),
    })
  );
  const time = queueClock();
  let wallOffset = Math.ceil(time.clock.now() / 1000) * 1000 - time.clock.now();
  const armed = new Set<() => void>();
  const clock = {
    now: () => time.clock.now() + wallOffset,
    schedule(run: () => void, delay: number) {
      const cancel = time.clock.schedule(run, delay);
      // Acknowledge on the next turn, after the owner's promise tails settle.
      for (const resolve of armed) setTimeout(resolve, 0);
      armed.clear();
      return cancel;
    },
  };
  function scheduled() {
    const signal = Promise.withResolvers<void>();
    armed.add(signal.resolve);
    return waitForBrowser('report timer rearm', signal.promise);
  }
  let started = false;
  const values = new Map<string, number>([
    ['playback.sessionGraceMinutes', 0],
    ['playback.pausedSessionMinutes', 1],
  ]);
  const changes = new Set<(key: string, value: string) => void>();
  const state = {
    declare(key: string, schema: { default: number }) {
      if (!values.has(key)) values.set(key, schema.default);
    },
    getTyped: (key: string) => Promise.resolve(values.get(key)),
    onChange(fn: (key: string, value: string) => void) {
      changes.add(fn);
      return () => {
        changes.delete(fn);
      };
    },
  } as State;
  const notify = createNotify();
  let events = 0;
  notify.subscribe((types) => {
    if (types.includes('nowPlaying')) events++;
  });
  const sessionListeners = new Set<() => void>();
  const nowPlaying = createNowPlaying({ nowPlaying: db.domain } as Store, {
    state,
    now: clock.now,
  });
  const reports = createPlaybackReports({
    nowPlaying,
    notify,
    clock,
    library: {
      getSong: () => Promise.resolve({ durationMs: 10000 } as SongRow),
    },
    serverRows: () => [],
    sessions: {
      onSessionsEnded(fn) {
        const ended = () => fn({ userId: 'u', sessionIds: ['session'] });
        sessionListeners.add(ended);
        return () => {
          sessionListeners.delete(ended);
        };
      },
    },
  });
  return {
    ...time,
    clock,
    jump(ms: number) {
      wallOffset += ms;
    },
    db,
    reports,
    nowPlaying,
    notify,
    state,
    scheduled,
    get statements() {
      return statements;
    },
    get events() {
      return events;
    },
    reset() {
      statements = events = 0;
    },
    async start() {
      await reports.startReportExpiry(state);
      started = true;
    },
    async tick(ms: number) {
      const next = time.delays().some((delay) => delay <= ms)
        ? scheduled()
        : undefined;
      time.advance(ms);
      await next;
    },
    async change(key: string, value: number) {
      const next = started ? scheduled() : undefined;
      values.set(key, value);
      for (const change of changes) change(key, String(value));
      await next;
    },
    async endSession() {
      const next = scheduled();
      await db.run("DELETE FROM sessions WHERE id = 'session'");
      for (const ended of sessionListeners) ended();
      await next;
    },
    async sessionReport() {
      await db.run(
        `INSERT INTO sessions (id, user_id, key_hash, device_name, user_agent, created_at, last_used_at)
        VALUES ('session', 'u', 'hash', 'phone', 'test', now(), now())`,
      );
      await reports.reportSessionPlayback({
        userId: 'u',
        sessionId: 'session',
        trackId: 'song',
        run: 1,
        sequence: 0,
        positionMs: 0,
        state: 'playing',
        playbackRate: 1,
        ignoreScrobble: true,
      });
    },
    async seed(durationMs: number | null = 10000, paused = false) {
      await db.run('UPDATE files SET duration_ms = 10000');
      await db.domain.set('alice', 'phone', 'song', 'stream', 0, {
        state: paused ? 'paused' : 'playing',
        playbackRate: 1,
        reportedAtMs: clock.now(),
        durationMs,
        restart: true,
      });
    },
    async [Symbol.asyncDispose]() {
      await reports.close();
      assertEquals(time.delays(), [], 'close cancels the timer');
      await db.close();
    },
  };
}

Deno.test('report timer: an empty server does no statements until the hourly clock check', async () => {
  await using f = await fixture();
  await f.start();
  assertEquals(f.delays(), [3600000]);
  f.reset();
  await f.tick(3599999);
  assertEquals(f.statements, 0);
  assertEquals(f.events, 0);
  await f.tick(1);
  assertEquals(f.delays(), [3600000]);
  assertEquals(f.events, 0);
});

Deno.test('report timer: the sweep setting bounds lateness for a nearby expiry and changes live', async () => {
  await using f = await fixture();
  await f.seed(500);
  await f.start();
  assertEquals(f.delays(), [1000]);
  await f.change('playback.sessionSweepSeconds', 0.1);
  assertEquals(f.delays(), [500]);
  f.reset();
  await f.tick(499);
  assertEquals(f.statements, 0);
  await f.tick(1);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
});

Deno.test('report timer: a distant expiry is revisited within an hour without deleting early', async () => {
  await using f = await fixture();
  await f.seed(7200000);
  await f.start();
  assertEquals(f.delays(), [3600000]);
  f.reset();
  await f.tick(3600000);
  assertEquals(f.events, 0);
  assertEquals(f.delays(), [3600000]);
  await f.tick(3600000);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
});

Deno.test('report timer: a forward wall-clock jump is noticed on the hourly check', async () => {
  await using f = await fixture();
  await f.seed(7200000);
  await f.start();
  f.jump(7200000);
  f.reset();
  await f.tick(3599999);
  assertEquals(f.statements, 0);
  await f.tick(1);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
});

Deno.test('report timer: a backward wall-clock jump cannot expire a report early', async () => {
  await using f = await fixture();
  await f.seed();
  await f.start();
  f.jump(-20000);
  f.reset();
  await f.tick(10000);
  assertEquals(f.events, 0);
  assertEquals(f.delays(), [20000]);
  f.reset();
  await f.tick(19999);
  assertEquals(f.statements, 0);
  await f.tick(1);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
});

Deno.test('report timer: a failed expiry commit emits nothing and retries without overlapping timers', async () => {
  await using f = await fixture();
  await f.seed();
  await f.start();
  f.db.failCommit();
  f.reset();
  await f.tick(10000);
  assertEquals(f.events, 0);
  assertEquals(f.delays(), [1000]);
  assertEquals((await f.db.domain.list()).length, 1);
  await f.tick(1000);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
  assertEquals(f.delays(), [3600000]);
});

Deno.test('report timer: another report cannot push a nearby expiry beyond its lateness bound', async () => {
  await using f = await fixture();
  await f.seed(500);
  await f.start();
  await f.tick(400);
  await f.reports.reportPlaying({
    username: 'bob',
    client: 'other',
    trackId: 'song',
    streamId: 'other',
  });
  assertEquals(f.delays(), [600]);
  f.reset();
  await f.tick(599);
  assertEquals(f.statements, 0);
  await f.tick(1);
  assertEquals(f.events, 1);
  assertEquals((await f.db.domain.list()).map((row) => row.username), ['bob']);
});

Deno.test('report timer case 1: session end removes its report once and rearms an empty server', async () => {
  await using f = await fixture();
  await f.sessionReport();
  await f.start();
  f.reset();
  await f.endSession();
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
  assertEquals(f.delays(), [3600000]);
  f.reset();
  await f.tick(10000);
  assertEquals(f.statements, 0);
  assertEquals(f.events, 0);
});

Deno.test('report timer: failed session cleanup retries promptly instead of waiting for its old deadline', async () => {
  await using f = await fixture();
  await f.sessionReport();
  await f.start();
  f.db.failCommit();
  f.reset();
  await f.endSession();
  assertEquals(f.events, 0);
  assertEquals(f.delays(), [1000]);
  await f.tick(1000);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
  assertEquals(f.delays(), [3600000]);
});

Deno.test('report timer case 2: account deletion has its own event and cancels obsolete expiry work', async () => {
  await using f = await fixture();
  await f.seed();
  await f.start();
  f.reset();
  await f.db.run("DELETE FROM now_playing WHERE user_id = 'u'");
  await f.db.run("DELETE FROM users WHERE id = 'u'");
  // The account service emits this only after its transaction commits.
  const next = f.scheduled();
  f.notify.emit(['users'], { users: ['u'] }, 'admins');
  f.notify.emit(['nowPlaying'], undefined, 'all');
  await next;
  assertEquals(f.events, 1);
  f.reset();
  await f.tick(10000);
  assertEquals(f.events, 0);
  await f.tick(10000);
  assertEquals(f.statements, 0);
});

Deno.test('report timer case 3: new, changed and stopped reports replace the sole expiry timer', async () => {
  await using f = await fixture();
  await f.start();
  await f.reports.reportPlayback({
    username: 'alice',
    client: 'phone',
    trackId: 'song',
    source: 'opensubsonic',
    state: 'playing',
    positionMs: 0,
    playbackRate: 1,
    ignoreScrobble: true,
  });
  assertEquals(f.delays(), [10000]);
  await f.tick(5000);
  await f.reports.reportPlayback({
    username: 'alice',
    client: 'phone',
    trackId: 'song',
    source: 'opensubsonic',
    state: 'playing',
    positionMs: 2000,
    playbackRate: 2,
    ignoreScrobble: true,
  });
  assertEquals(f.delays(), [4000]);
  f.reset();
  await f.tick(3999);
  assertEquals(f.statements, 0);
  await f.tick(1);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
  await f.tick(1000);
  assertEquals(f.events, 1);
  await f.reports.reportPlaying({
    username: 'alice',
    client: 'phone',
    trackId: 'song',
    streamId: 'again',
  });
  await f.reports.reportStopped({ streamId: 'again' });
  assertEquals(f.delays(), [3600000]);
});

for (
  const key of ['playback.sessionGraceMinutes', 'playback.pausedSessionMinutes']
) {
  Deno.test(`report timer case 4: ${key} changes recompute the deadline`, async () => {
    await using f = await fixture();
    await f.change(key, 2);
    await f.seed(10000, key.includes('paused'));
    await f.start();
    await f.change(key, 1);
    assertEquals(f.delays(), [key.includes('paused') ? 60000 : 70000]);
    f.reset();
    const due = f.delays()[0];
    await f.tick(due - 1);
    assertEquals(f.statements, 0);
    await f.tick(1);
    assertEquals(f.events, 1);
    assertEquals(await f.db.domain.list(), []);
  });
}

Deno.test('report timer case 5: startup expires persisted rows once and schedules the earliest survivor', async () => {
  await using f = await fixture();
  await f.seed();
  await f.db.domain.set('bob', 'other', 'song', 'other', 0, {
    state: 'playing',
    playbackRate: 1,
    reportedAtMs: f.clock.now() - 20000,
    durationMs: 10000,
    restart: true,
  });
  f.reset();
  await f.start();
  assertEquals(f.events, 1);
  assertEquals(f.delays(), [10000]);
  f.reset();
  await f.tick(9999);
  assertEquals(f.statements, 0);
  await f.tick(1);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
});

Deno.test('report timer case 6: catalog publication recomputes a legacy duration-based deadline', async () => {
  await using f = await fixture();
  await f.seed(null);
  await f.start();
  await f.db.run('UPDATE files SET duration_ms = 5000');
  const next = f.scheduled();
  f.notify.emit(['library'], undefined, 'all');
  await next;
  assertEquals(f.delays(), [5000]);
  f.reset();
  await f.tick(4999);
  assertEquals(f.statements, 0);
  await f.tick(1);
  assertEquals(f.events, 1);
  assertEquals(await f.db.domain.list(), []);
});
