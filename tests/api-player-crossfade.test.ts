import { assert, assertEquals, assertRejects } from '@std/assert';
import { crossfadeHttp } from './helpers/crossfade-http.ts';
import { crossfadeReference } from './helpers/crossfade-proof.ts';
import type { CrossfadeRecord } from '../src/playback-mix.ts';
import {
  holdOccurrenceAppend,
  nativeHttpFixture,
} from './helpers/playback-native-http.ts';
import {
  concatenate,
  timelineControl,
  timelineLibraryProof,
  timelinePcm,
  timelineUntil,
} from './helpers/timeline-proof.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';

function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name: `player crossfade: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}
const parts = [timelinePcm(22050 + 137), timelinePcm(22050 + 19, 2)];

for (const supplied of [false, true]) {
  test(`setup failure releases acquired receivers and ${supplied ? 'preserves caller' : 'removes owned'} directory`, async () => {
    const directory = await Deno.makeTempDir({
      prefix: 'crossfade-setup-failure-',
    });
    await Deno.writeTextFile(`${directory}/db`, 'not a store directory');
    const listeners: Deno.Listener[] = [];
    const listen = Deno.listen, makeTempDir = Deno.makeTempDir;
    Deno.listen = new Proxy(listen, {
      apply(target, self, args) {
        const listener: Deno.Listener = Reflect.apply(target, self, args);
        listeners.push(listener);
        return listener;
      },
    });
    Deno.makeTempDir = () => Promise.resolve(directory);
    try {
      await assertRejects(() =>
        crossfadeHttp({ parts, ...(supplied ? { directory } : {}) })
      );
      assertEquals(
        listeners.length,
        2,
        'both receivers were acquired before setup failed',
      );
      for (const listener of listeners) {
        await assertRejects(() => listener.accept(), Deno.errors.BadResource);
      }
      if (supplied) {
        assertEquals(
          await Deno.readTextFile(`${directory}/db`),
          'not a store directory',
        );
      } else {
        await assertRejects(() => Deno.stat(directory), Deno.errors.NotFound);
      }
    } finally {
      Deno.listen = listen;
      Deno.makeTempDir = makeTempDir;
      if (supplied) await Deno.remove(directory, { recursive: true });
    }
  });
}

test('teardown attempts all later releases after persistence fails', async () => {
  const t = await crossfadeHttp({ parts });
  const close = t.persistence.close.bind(t.persistence);
  const failure = new Error('injected persistence cleanup failure');
  t.persistence.close = async () => {
    await close();
    throw failure;
  };
  const error = await assertRejects(() => t.close(), AggregateError);
  assertEquals(error.errors.length, 1);
  assertEquals(error.errors[0].cause, failure);
  for (const receiver of t.receivers) {
    using rebound = Deno.listen({ hostname: '127.0.0.1', port: receiver.port });
    assertEquals((rebound.addr as Deno.NetAddr).port, receiver.port);
  }
  await assertRejects(() => fetch(t.f.origin));
  await assertRejects(() => Deno.stat(t.directory), Deno.errors.NotFound);
});

test('fresh and upgrade default to zero without refreshing saved playback', async () => {
  const directory = await Deno.makeTempDir({ prefix: 'crossfade-upgrade-' });
  let store = await openStore(directory);
  try {
    assertEquals((await store.players.list())[0].crossfadeMs, 0);
    const q = rawSql(store);
    await q.run(
      `INSERT INTO player_state (player_id, state, current_index, position_ms, repeat, shuffle, consume, updated_at)
       VALUES (1, 'play', NULL, 4321, 'all', false, true, TIMESTAMPTZ '2020-01-02 03:04:05.678+00')`,
    );
    const before = await store.playback.loadPlayerState(1);
    await q.run('ALTER TABLE players DROP COLUMN crossfade_ms');
    await q.run("DELETE FROM migrations WHERE id = 'players-crossfade-001'");
    await store.close();
    store = await openStore(directory);
    assertEquals((await store.players.list())[0].crossfadeMs, 0);
    assertEquals(await store.playback.loadPlayerState(1), before);
  } finally {
    await store.close();
    await Deno.remove(directory, { recursive: true });
  }
});

test('authenticated PATCH, restart and independent players reach rendered mixed PCM', async () => {
  const directory = await Deno.makeTempDir({ prefix: 'crossfade-restart-' });
  let t = await crossfadeHttp({ parts, directory });
  try {
    assertEquals((await t.current()).crossfadeMs, 0);
    const { player: kitchen } = await t.json('/players', 'POST', {
      name: 'Kitchen',
    }, 201);
    const kitchenCoreId = Number(kitchen.id);
    await t.add();
    await t.add(kitchen.id);
    const snapshot = await t.f.store.playback.loadPlayerState(1);
    const events: { types: string[]; keys: unknown }[] = [];
    const off = t.f.notify!.subscribe((types, keys) =>
      events.push({ types, keys })
    );
    await t.patch({ crossfadeMs: 100 });
    off();
    assertEquals((await t.current()).crossfadeMs, 100);
    assertEquals((await t.current(kitchen.id)).crossfadeMs, 0);
    assertEquals(
      await t.f.store.playback.loadPlayerState(1),
      snapshot,
      'setting does not make a bookmark fresh',
    );
    assertEquals(t.players.get(1).lastCommand()?.source.kind, 'http');
    assert(
      events.some((e) =>
        e.types.includes('options') && JSON.stringify(e.keys).includes('"1"')
      ),
    );
    await t.close();
    t = await crossfadeHttp({ parts, directory });
    assertEquals((await t.current()).crossfadeMs, 100);
    assertEquals((await t.current(kitchen.id)).crossfadeMs, 0);
    await t.command('play');
    await timelineUntil(
      'Home drain',
      () => t.players.get(1).playerView().state === 'stop',
    );
    const expected = crossfadeReference(parts, 4410).pcm;
    const session = t.receivers[0].sessions[0], trace = t.traces.get(1)!;
    assertEquals(trace.realAudio(session), expected);
    assertEquals(
      trace.scheduledRealAudio(session, t.receivers[0].nowMs()),
      expected,
    );
    assertEquals(
      t.records.filter((r) => r.playerId === 1).map((r) => r.appliedFrames),
      [4410n],
    );
    await t.players.setSpeakers(kitchenCoreId, ['2']);
    await timelineUntil(
      'Home transport released',
      () => session.closedAtMs !== null,
    );
    await t.command('play', kitchen.id);
    await timelineUntil(
      'Kitchen drain',
      () => t.players.get(kitchenCoreId).playerView().state === 'stop',
    );
    const peer = t.receivers[1].sessions[0],
      other = t.traces.get(kitchenCoreId)!;
    assertEquals(
      other.scheduledRealAudio(peer, t.receivers[1].nowMs()),
      concatenate(parts),
    );
    assertEquals(t.records.filter((r) => r.playerId === kitchenCoreId), []);
    assertEquals((await t.current()).crossfadeMs, 100);
    // The destination retains its own setting across both kinds of copy.
    await t.patch({ crossfadeMs: 25 }, kitchen.id);
    for (const kind of ['add', 'replace']) {
      await t.json(`/players/1/queue/copy/${kind}`, 'POST', {
        targetPlayerId: kitchen.id,
      }, 204);
      assertEquals((await t.current(kitchen.id)).crossfadeMs, 25);
    }
    const own = await t.own();
    assert(!('crossfadeMs' in own) && !('crossfade' in own));
    await timelineLibraryProof();
  } finally {
    await t.close();
    await Deno.remove(directory, { recursive: true });
  }
});

test('invalid whole bodies and rejected auth/Origin never mutate settings or modes', async () => {
  const t = await crossfadeHttp({ parts });
  try {
    for (
      const crossfadeMs of [
        -1,
        13_001,
        1_000_000_000,
        1.5,
        null,
        '100',
        false,
        {},
        Number.MAX_SAFE_INTEGER,
        2 ** 53,
      ]
    ) {
      const response = await t.f.json('/api/v1/players/1', 'PATCH', {
        name: 'Should not rename',
        repeat: 'all',
        isConsumeEnabled: true,
        crossfadeMs,
      }, t.credential);
      const error = await response.json();
      assertEquals(response.status, 400, JSON.stringify(error));
      assertEquals(error.code, 'invalid_field');
      const current = await t.current();
      assertEquals([
        current.name,
        current.repeat,
        current.isConsumeEnabled,
        current.crossfadeMs,
      ], ['Home', 'off', false, 0]);
    }
    const denied = await t.f.json('/api/v1/players/1', 'PATCH', {
      crossfadeMs: 100,
    });
    assertEquals(denied.status, 401, await denied.text());
    const origin = await t.f.json(
      '/api/v1/players/1',
      'PATCH',
      { crossfadeMs: 100 },
      t.credential,
      'http://other.home',
    );
    assertEquals(origin.status, 403, await origin.text());
    assertEquals((await t.current()).crossfadeMs, 0);
    const cookie = await t.f.login('cookie');
    for (const crossfadeMs of [13_000, 0]) {
      const accepted = await t.f.json('/api/v1/players/1', 'PATCH', {
        crossfadeMs,
      }, cookie.credential);
      assertEquals(accepted.status, 200, await accepted.text());
      assertEquals((await t.current()).crossfadeMs, crossfadeMs);
      assertEquals(
        (await t.f.store.players.list())[0].crossfadeMs,
        crossfadeMs,
      );
    }
  } finally {
    await t.close();
  }
});

test('restore rejects a legacy out-of-range crossfade without rewriting saved data', async () => {
  const directory = await Deno.makeTempDir({
    prefix: 'crossfade-legacy-range-',
  });
  const db = `${directory}/db`;
  let store = await openStore(db);
  try {
    await rawSql(store).run(
      'UPDATE players SET crossfade_ms = 1000000000 WHERE id = 1',
    );
    await rawSql(store).run(
      `INSERT INTO player_state (player_id, state, current_index, position_ms, repeat, shuffle, consume, updated_at)
       VALUES (1, 'pause', NULL, 4321, 'all', false, true, TIMESTAMPTZ '2020-01-02 03:04:05.678+00')`,
    );
    const before = await store.playback.loadPlayerState(1);
    await store.close();
    await assertRejects(
      () => crossfadeHttp({ parts, directory }),
      RangeError,
      '0 to 13000',
    );
    store = await openStore(db);
    assertEquals(await rawSql(store).all('SELECT crossfade_ms FROM players'), [{
      crossfade_ms: 1_000_000_000n,
    }]);
    assertEquals(await store.playback.loadPlayerState(1), before);
  } finally {
    await store.close();
    await Deno.remove(directory, { recursive: true });
  }
});

test('published setting has one command and a retained exact C4 save batch', async () => {
  const t = await crossfadeHttp({ parts });
  const original = t.f.store.players.saveChanges;
  const attempts: Parameters<typeof original>[0][] = [];
  let fail = true;
  try {
    await t.persistence.drain();
    t.f.store.players.saveChanges = async (batch) => {
      attempts.push(structuredClone(batch));
      if (fail) throw new Error('crossfade save unavailable');
      await original(batch);
    };
    await t.patch({ crossfadeMs: 100 });
    const command = t.players.get(1).lastCommand();
    assertEquals((await t.current()).crossfadeMs, 100);
    assertEquals((await t.f.store.players.list())[0].crossfadeMs, 0);
    const unhealthy = await t.f.request('/_/health');
    assertEquals(unhealthy.status, 503);
    assertEquals((await unhealthy.json()).persistence.pendingWrites, 1);
    assertEquals(attempts[0].players?.[0].crossfadeMs, 100);
    assert(
      !attempts[0].players?.[0].state,
      'setting save is not a fresh playback snapshot',
    );
    fail = false;
    await t.persistence.drain();
    assertEquals(attempts.at(-1), attempts[0]);
    assertEquals((await t.f.store.players.list())[0].crossfadeMs, 100);
    assertEquals(
      t.players.get(1).lastCommand(),
      command,
      'save never replays the command',
    );
    const healthy = await t.f.request('/_/health');
    assertEquals(healthy.status, 200);
    await healthy.body?.cancel();
  } finally {
    fail = false;
    await t.close();
  }
});

test('enabling crossfade during A holds only unsubmitted PCM for the next boundary', async () => {
  const bytes = [timelinePcm(44100 + 137), timelinePcm(44100 + 19, 2)];
  const resumeDecoder = Promise.withResolvers<void>();
  let heldFrames = 0n;
  const records: CrossfadeRecord[] = [];
  const f = await nativeHttpFixture({
    pcm: bytes[0],
    additionalPcm: [bytes[1]],
    crossfadeObserved: (record) => records.push(record),
    async afterDecodedChunk(path, frames) {
      if (!path.endsWith('source.wav') || heldFrames) return;
      heldFrames = frames;
      await resumeDecoder.promise;
    },
  });
  try {
    const c = await timelineControl(f);
    await c.add();
    await c.command('play');
    await timelineUntil(
      'A stalls after submitting its first unfaded chunk',
      () => heldFrames > 0n,
    );
    assertEquals(
      (await f.native.source(f.native.epoch, 1n))?.acceptedFrames,
      heldFrames,
    );
    await c.modes({ crossfadeMs: 100 });
    resumeDecoder.resolve();
    await timelineUntil(
      'the newly enabled A/B overlap drains',
      () => f.playback.playerView().state === 'stop',
    );
    assertEquals(records.map((r) => [r.requestedFrames, r.appliedFrames]), [[
      4410n,
      4410n,
    ]]);
    const expected = crossfadeReference(bytes, 4410).pcm;
    assertEquals(
      expected.subarray(0, Number(heldFrames) * 4),
      bytes[0].subarray(0, Number(heldFrames) * 4),
    );
    assertEquals(
      f.audio.scheduledRealAudio(f.receiver.sessions[0], f.receiver.nowMs()),
      expected,
    );
  } finally {
    resumeDecoder.resolve();
    await f.close();
  }
});

test('disabling crossfade during B head wait leaves the uncommitted A/B boundary gapless', async () => {
  const bytes = [timelinePcm(44100 + 137), timelinePcm(44100 + 19, 2)];
  const resumeHead = Promise.withResolvers<void>();
  const resumeWait = Promise.withResolvers<void>();
  let waiting = false;
  const records: CrossfadeRecord[] = [];
  const f = await nativeHttpFixture({
    pcm: bytes[0],
    additionalPcm: [bytes[1]],
    crossfadeObserved: (record) => records.push(record),
    async afterDecodedChunk(path) {
      if (path.endsWith('next-0.wav')) await resumeHead.promise;
    },
    async crossfadeWaiting() {
      waiting = true;
      await resumeWait.promise;
    },
  });
  try {
    const c = await timelineControl(f);
    await c.add();
    await c.modes({ crossfadeMs: 400 });
    await c.command('play');
    await timelineUntil(
      'the reader waits for B before binding an overlap',
      () => waiting,
    );
    assertEquals(records, []);
    await c.modes({ crossfadeMs: 0 });
    resumeHead.resolve();
    resumeWait.resolve();
    await timelineUntil(
      'the unfaded A/B boundary and both tails drain',
      () => f.playback.playerView().state === 'stop',
    );
    assertEquals(records, [], 'no stale 400 ms overlap is committed');
    assertEquals(
      f.audio.scheduledRealAudio(f.receiver.sessions[0], f.receiver.nowMs()),
      concatenate(bytes),
    );
  } finally {
    resumeHead.resolve();
    resumeWait.resolve();
    await f.close();
  }
});

test('accepted overlap keeps its setting, scheduled current, position and metadata origin', async () => {
  const bytes = [
    timelinePcm(44100 + 137),
    timelinePcm(44100 + 19, 2),
    timelinePcm(44100 + 73, 3),
  ];
  const held = Promise.withResolvers<void>();
  let blocked = false;
  // B stays current until it has been read: its tail is withheld.
  const incoming = holdOccurrenceAppend(2n, 352n);
  const f = await nativeHttpFixture({
    pcm: bytes[0],
    additionalPcm: bytes.slice(1),
    metadata: true,
    titles: ['Fade A', 'Fade B', 'Fade C'],
    async append(request, append) {
      const result = await incoming.append(request, append);
      if (request.source === 2n && result.acceptedFrames && !blocked) {
        blocked = true;
        await held.promise;
      }
      return result;
    },
  });
  const published: { id: number; position: number; completedA: boolean }[] = [];
  const off = f.fixture.notify!.subscribe(() => {
    const view = f.playback.playerView();
    if (view.current) {
      published.push({
        id: view.current.id,
        position: view.itemProgressMs,
        completedA: f.completions.some((r) =>
          r.source === 1n && r.status === 'complete'
        ),
      });
    }
  });
  try {
    const c = await timelineControl(f);
    await c.add();
    await c.modes({ crossfadeMs: 100 });
    const entries = f.playback.queueView().items;
    await c.command('play');
    await timelineUntil('B accepted after its mixed head', () => blocked);
    await c.modes({ crossfadeMs: 0 });
    assertEquals((await c.current()).current.entryId, String(entries[0].id));
    held.resolve();
    await timelineUntil(
      'B scheduled with its head already played',
      async () =>
        (await c.current()).current?.entryId === String(entries[1].id),
    );
    assert((await c.current()).positionMs >= 100);
    assertEquals((await f.own('/player')).item_id, entries[1].id);
    incoming.release();
    const session = f.receiver.sessions[0];
    await timelineUntil(
      'B timed metadata sent',
      () =>
        session.parameters.some((p) =>
          new TextDecoder().decode(p.body).includes('Fade B')
        ),
    );
    const marker = session.parameters.find((p) =>
      new TextDecoder().decode(p.body).includes('Fade B')
    )!;
    const record = session.wire.find((e) => e.kind === 'record');
    assert(record?.kind === 'record');
    const anchor = Number(/rtptime=(\d+)/.exec(record.rtpInfo)![1]);
    assertEquals(
      Number(/rtptime=(\d+)/.exec(marker.rtpInfo!)![1]),
      (anchor + bytes[0].length / 4) % 2 ** 32,
    );
    const firstB = published.find((p) => p.id === entries[1].id)!;
    assertEquals(firstB.position, 100, 'B is never published at zero');
    assert(
      firstB.completedA,
      'A stays current through its final contributing frame',
    );
    const progressFrames = session.parameters.flatMap((p) => {
      const body = new TextDecoder().decode(p.body);
      const value = /progress: (\d+)\/(\d+)\/(\d+)/.exec(body);
      return value
        ? [(Number(value[2]) - Number(value[1]) + 2 ** 32) % 2 ** 32]
        : [];
    });
    assert(
      progressFrames.includes(4410),
      'receiver progress begins B at its mixed head offset',
    );
    await timelineUntil(
      'all real tails rendered',
      () => f.playback.playerView().state === 'stop',
    );
    const actual = f.audio.scheduledRealAudio(session, f.receiver.nowMs());
    const first = crossfadeReference(bytes.slice(0, 2), 4410).pcm;
    assertEquals(
      actual,
      concatenate([first, bytes[2]]),
      'A/B retains 100 ms; uncommitted B/C uses zero',
    );
    await timelineLibraryProof();
  } finally {
    held.resolve();
    incoming.release();
    off();
    await f.close();
  }
});

for (const phase of ['first head', 'next chunk'] as const) {
  test(`enabled setting never waits for incoming ${phase} to finish A`, async () => {
    const held = Promise.withResolvers<void>();
    const incoming = Promise.withResolvers<void>();
    let blocked = false;
    const bytes = [timelinePcm(22050 + 137), timelinePcm(22050 + 19, 2)];
    const f = await nativeHttpFixture({
      pcm: bytes[0],
      additionalPcm: [bytes[1]],
      async beforeDecode(path) {
        if (phase === 'first head' && path.endsWith('next-0.wav')) {
          blocked = true;
          incoming.resolve();
          await held.promise;
        }
      },
      async afterDecodedChunk(path) {
        if (path.endsWith('source.wav')) await incoming.promise;
        else if (phase === 'next chunk') {
          blocked = true;
          incoming.resolve();
          await held.promise;
        }
      },
    });
    try {
      const c = await timelineControl(f);
      await c.add();
      await c.modes({ crossfadeMs: 1 });
      await c.command('play');
      await timelineUntil('incoming decoder is parked', () => blocked);
      await timelineUntil(
        'A tail completes despite parked incoming input',
        () =>
          f.completions.some((r) => r.source === 1n && r.status === 'complete'),
      );
      const expected = phase === 'first head'
        ? concatenate(bytes)
        : crossfadeReference(bytes, 44).pcm;
      assertEquals(
        f.audio.scheduledRealAudio(
          f.receiver.sessions[0],
          f.receiver.nowMs(),
          0,
          true,
        ),
        expected.subarray(0, bytes[0].length),
      );
      held.resolve();
      await timelineUntil(
        'incoming source drains',
        () => f.playback.playerView().state === 'stop',
      );
      assertEquals(
        f.audio.scheduledRealAudio(f.receiver.sessions[0], f.receiver.nowMs()),
        expected,
      );
    } finally {
      held.resolve();
      incoming.resolve();
      await f.close();
    }
  });
}

test('manual next with a saved setting has a solo new prefix then a natural fade', async () => {
  const bytes = [
    timelinePcm(44100 + 137),
    timelinePcm(44100 + 19, 2),
    timelinePcm(44100 + 73, 3),
  ];
  const f = await nativeHttpFixture({
    pcm: bytes[0],
    additionalPcm: bytes.slice(1),
    persist: true,
  });
  try {
    const c = await timelineControl(f);
    await c.add();
    await c.modes({ crossfadeMs: 100 });
    await c.command('play');
    await timelineUntil(
      'old future is accepted',
      () => !!f.key && f.key.source >= 2n,
    );
    await c.command('next');
    assertEquals((await c.current()).crossfadeMs, 100);
    await timelineUntil(
      'new natural suffix drains',
      () => f.playback.playerView().state === 'stop',
    );
    const session = f.receiver.sessions[0];
    assertEquals(session.flushes, 1);
    assertEquals(
      f.audio.scheduledRealAudio(session, f.receiver.nowMs(), 1),
      crossfadeReference(bytes.slice(1), 4410).pcm,
    );
    assertEquals((await f.fixture.store.players.list())[0].crossfadeMs, 100);
  } finally {
    await f.close();
  }
});

test('OwnTone previous counts the already played overlap head', async () => {
  const bytes = [timelinePcm(44100 * 4), timelinePcm(44100 * 4, 2)];
  // B, then its restart, stay current until each HTTP read: both tails are
  // withheld. The restart is a new occurrence, in its own epoch.
  const incoming = holdOccurrenceAppend(2n, 352n);
  const restarted = holdOccurrenceAppend(3n, 352n);
  const f = await nativeHttpFixture({
    pcm: bytes[0],
    additionalPcm: [bytes[1]],
    append: (request, append) =>
      (request.source === 3n ? restarted : incoming).append(request, append),
  });
  try {
    const c = await timelineControl(f);
    await c.add();
    await c.modes({ crossfadeMs: 3200 });
    const b = f.playback.queueView().items[1].id;
    await c.command('play');
    await timelineUntil(
      'B is current after its 3.2-second overlap head',
      () => f.playback.playerView().current?.id === b,
    );
    await timelineUntil(
      'held B suffix presented',
      () => incoming.presented(f.native),
    );
    assert((await c.current()).positionMs >= 3200);
    await f.own('/player/previous', 'PUT');
    await timelineUntil(
      'held restart presented',
      () => restarted.presented(f.native),
    );
    assertEquals(
      (await c.current()).current.entryId,
      String(b),
      'OwnTone restarts B, not A',
    );
    restarted.release();
    await timelineUntil(
      'restarted B drains',
      () => f.playback.playerView().state === 'stop',
    );
    const expected = concatenate([
      crossfadeReference(bytes, 141120).pcm.subarray(0, bytes[0].length),
      bytes[1],
    ]);
    assertEquals(
      f.audio.scheduledRealAudio(
        f.receiver.sessions[0],
        f.receiver.nowMs(),
        0,
        true,
      ),
      expected,
    );
  } finally {
    incoming.release();
    restarted.release();
    await f.close();
  }
});
