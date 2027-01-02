import { assert, assertEquals, assertRejects } from '@std/assert';
import { HttpError } from '@pathfinder/pathfinder';
import type { Invalidation } from '../layers/melofon/events.ts';
import { playerPayload } from '../layers/melofon/players.ts';
import type { HatContext, PlayerRow } from '../layers/melofon/types.ts';
import { apiFixture, error } from './helpers/api.ts';
import { restored } from './helpers/prepared.ts';
import { openStore } from '../src/store/index.ts';
import { seedFirstUser } from '../src/users.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createLibrary } from '../src/library.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createPlayers } from '../src/players.ts';
import { createPlaybackReports } from '../src/playback-reports.ts';
import { createPersistence } from '../src/persistence.ts';
import { createOutputs } from '../src/player.ts';
import { outputPlayerId } from '../src/player-outputs.ts';
import { createSpeakers } from '../src/speakers.ts';
import { createPlaybackCapacity } from '../src/playback-capacity.ts';
import { createQueueResolver } from '../src/queue-source.ts';
import { createUserService } from '../src/user.ts';
import { createAnnotation } from '../src/annotation.ts';
import { createListens } from '../src/listens.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createFolders } from '../src/folders.ts';
import { createQueueExpansion } from '../src/queue-expansion.ts';
import { createPlayback } from '../src/playback.ts';
import { createPlayer } from '../src/player.ts';
import { imageHash } from '../src/images.ts';
import { tagged } from './helpers/tagged.ts';
import { engineForTesting } from '../src/store/engine.ts';

async function setup(
  beforePrepare?: () => Promise<void>,
  retryTimer?: Parameters<typeof createPersistence>[4],
) {
  const wall = Date.now();
  const dir = await restored('api-players', async (dir) => {
    const store = await openStore(dir);
    try {
      await seedFirstUser(store, {
        listen: undefined,
        dataDir: dir,
        user: 'admin',
        password: 'password-admin',
        secret: 'test-secret',
      });
      await createLibraries(store).add(
        'Music',
        await Deno.realPath('tests/fixtures/library'),
      );
      await scanLibrary(store);
    } finally {
      await store.close();
    }
  }, 'melofon-api-players-');
  let players!: Awaited<ReturnType<typeof createPlayers>>;
  let reports!: ReturnType<typeof createPlaybackReports>;
  let outputs!: ReturnType<typeof createOutputs>;
  let persistence!: ReturnType<typeof createPersistence>;
  const f = await apiFixture({
    storeDir: dir,
    allLayers: true,
    services: async (f) => {
      const library = createLibrary(f.store);
      const nowPlaying = createNowPlaying(f.store);
      persistence = createPersistence(
        f.store,
        undefined,
        undefined,
        undefined,
        retryTimer,
      );
      outputs = createOutputs({ notify: f.notify, persistence });
      const speakers = createSpeakers({
        outputs,
        changePreferences: persistence.changePlayers,
        adapterView: () => ({
          preparation: { state: 'unresolved', targetRevision: 1 },
        }),
        prepare: () => Promise.resolve(true),
      });
      reports = createPlaybackReports({
        nowPlaying,
        library,
        notify: f.notify,
        serverRows: () => players.serverRows(),
      });
      players = await createPlayers({
        store: f.store,
        persistence,
        outputs,
        reports,
        notify: f.notify!,
        clock: { now: () => wall, monotonicNow: () => 0 },
        maxResumeAgeMs: 300000,
        capacity: createPlaybackCapacity({ protocol: 'AirPlay' }),
        playback: {
          library,
          nowPlaying,
          cfg: {},
          state: f.state,
          expandQueueReference: createQueueExpansion({
            library,
            playlists: createPlaylists(f.store),
            folders: createFolders(f.store),
          }),
          resolveQueueReference: createQueueResolver({
            getSong: library.getSong,
            getStation: f.store.radio.get,
          }),
        },
        targets: (id) => ({
          hasPlaybackTarget: () => speakers.hasPlaybackTarget(id),
          preparePlayback: async (signal) => {
            await beforePrepare?.();
            await speakers.preparePlayback(signal, id);
          },
        }),
      });
      return {
        players,
        persistence,
        speakers,
        library,
        playlists: createPlaylists(f.store),
        playback: players.playback,
        user: createUserService(f.store, f.cfg),
        annotation: createAnnotation(f.store),
        listens: createListens(f.store),
      };
    },
  });
  await f.auth.users.create(f.admin.id, {
    username: 'member',
    password: 'password-member',
    role: 'user',
  });
  const songs = await createLibrary(f.store).listSongs({ offset: 0, size: 2 });
  const addSpeaker = async (id: string, type = 'Test', adopted = true) => {
    outputs.register({
      id,
      name: `Speaker ${id}`,
      type,
      selected: false,
      volume: 42,
    });
    if (adopted) await outputs.adopt(id);
  };
  const read = async (path: string, credential: string) => {
    const response = await f.get(path, credential, {
      Origin: 'http://other.home',
    });
    assertEquals(response.status, 200, await response.clone().text());
    assertEquals(response.headers.get('cache-control'), 'private, no-store');
    return await response.json();
  };
  const command = async (
    path: string,
    method: string,
    credential: string,
    body?: unknown,
    status = 204,
  ) => {
    const response = await f.json(path, method, body, credential);
    assertEquals(response.status, status, await response.clone().text());
    return status === 204
      ? (await response.body?.cancel(), undefined)
      : response.json();
  };
  return {
    f,
    dir,
    players,
    outputs,
    persistence,
    songs,
    addSpeaker,
    read,
    command,
    async close() {
      await players.close();
      await reports.close();
      await persistence.drain();
      await f.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

function assertUnchangedStoppedPlayer(
  actual: { positionAtMs: number; state: string },
  before: { positionAtMs: number; state: string },
) {
  assertEquals(actual.state, 'stopped');
  assert(Number.isSafeInteger(actual.positionAtMs));
  assert(actual.positionAtMs >= before.positionAtMs);
  assertEquals(actual, { ...before, positionAtMs: actual.positionAtMs });
}

async function whileCommitHeld<T>(result: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('No outcome while COMMIT remains held')),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

Deno.test('volume, membership and linking answer before held COMMIT and save whole batches in command order', async () => {
  const t = await setup();
  const engine = engineForTesting(t.f.store), original = engine.exclusive;
  const held = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const saveChanges = t.f.store.players.saveChanges;
  const batches: Parameters<typeof saveChanges>[0][] = [];
  let write: Promise<unknown> = Promise.resolve();
  try {
    const { credential } = await t.f.login('bearer');
    await t.addSpeaker('held-preferences');
    await t.persistence.drain();
    await t.read('/api/v1/me', credential);
    await original(async () => {});
    t.f.store.players.saveChanges = async function observeOrderedBatch(
      changes,
    ) {
      batches.push(structuredClone(changes));
      await saveChanges(changes);
    };
    engine.exclusive = (fn) =>
      original((q) =>
        fn({
          ...q,
          async run(sql) {
            if (sql === 'COMMIT') {
              held.resolve();
              await release.promise;
            }
            await q.run(sql);
          },
        })
      );
    write = t.f.store.state.set('held.preferences', 'saved');
    await held.promise;
    await whileCommitHeld(t.command(
      '/api/v1/players/1/speakers/held-preferences',
      'PUT',
      credential,
      {},
      200,
    ));
    assertEquals(t.outputs.get('held-preferences')!.playerId, 1);
    for (const linked of [false, true]) {
      await whileCommitHeld(t.command(
        '/api/v1/players/1/speakers/held-preferences',
        'PATCH',
        credential,
        { isLinked: linked },
        200,
      ));
      assertEquals(t.outputs.get('held-preferences')!.linked, linked);
    }
    for (const volume of [64, 71]) {
      await whileCommitHeld(t.command(
        '/api/v1/players/1/volume',
        'PUT',
        credential,
        { volume },
        200,
      ));
      assertEquals(t.players.get(1).playerView().volume, volume);
      assertEquals(t.outputs.get('held-preferences')!.volume, volume - 8);
    }
    await whileCommitHeld(t.command(
      '/api/v1/players/1/speakers/held-preferences',
      'DELETE',
      credential,
    ));
    assertEquals(t.outputs.get('held-preferences')!.playerId, null);
    assertEquals(t.persistence.health(), { pendingWrites: 6 });
    release.resolve();
    await write;
    await t.persistence.drain();
    assertEquals(
      batches.map((batch) =>
        batch.outputs?.map(({ playerId, linked, volume }) => ({
          playerId,
          linked,
          volume,
        }))
      ),
      [
        [{ playerId: 1, linked: true, volume: 42 }],
        [{ playerId: 1, linked: false, volume: 42 }],
        [{ playerId: 1, linked: true, volume: 42 }],
        [{ playerId: 1, linked: true, volume: 56 }],
        [{ playerId: 1, linked: true, volume: 63 }],
        [{ playerId: null, linked: true, volume: 63 }],
      ],
    );
    assertEquals(
      batches.flatMap((batch) =>
        batch.players?.filter((row) => row.volume !== undefined)
          .map((row) => row.volume) ?? []
      ),
      [64, 71],
    );
    assertEquals((await t.f.store.players.list())[0].volume, 71);
    assertEquals((await t.f.store.speakers.loadAdopted())[0].volume, 63);
    assertEquals(
      (await t.f.store.speakers.loadMemberships())[0].playerId,
      null,
    );
    assertEquals(t.persistence.health(), { pendingWrites: 0 });
  } finally {
    release.resolve();
    await write;
    engine.exclusive = original;
    t.f.store.players.saveChanges = saveChanges;
    await t.close();
  }
});

Deno.test('rename answers before held COMMIT but old-name creation waits for saved rename', async () => {
  const t = await setup();
  const engine = engineForTesting(t.f.store), original = engine.exclusive;
  const held = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let write: Promise<unknown> = Promise.resolve();
  let creating: Promise<unknown> | undefined;
  try {
    const { credential } = await t.f.login('bearer');
    await t.read('/api/v1/me', credential);
    await original(async () => {});
    engine.exclusive = (fn) =>
      original((q) =>
        fn({
          ...q,
          async run(sql) {
            if (sql === 'COMMIT') {
              held.resolve();
              await release.promise;
            }
            await q.run(sql);
          },
        })
      );
    write = t.f.store.state.set('held.rename', 'saved');
    await held.promise;
    await whileCommitHeld(t.players.rename(1, 'Den'));
    assertEquals(t.players.list()[0].name, 'Den');
    const drained = Promise.withResolvers<void>();
    const drain = t.persistence.drain;
    let created = false;
    t.persistence.drain = function observeNameReservation() {
      drained.resolve();
      return drain();
    };
    creating = t.players.create(' HOME ').then((row) => {
      created = true;
      return row;
    });
    await whileCommitHeld(drained.promise);
    assertEquals(created, false, 'old name stays reserved until durable save');
    release.resolve();
    await write;
    await creating;
    assertEquals((await t.f.store.players.list()).map((row) => row.name), [
      'Den',
      'HOME',
    ]);
  } finally {
    release.resolve();
    await write;
    await creating;
    engine.exclusive = original;
    await t.close();
  }
});

Deno.test('HTTP controls and memory payloads finish before a held COMMIT releases', async () => {
  const t = await setup();
  const engine = engineForTesting(t.f.store), original = engine.exclusive;
  const held = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let write: Promise<unknown> = Promise.resolve();
  try {
    const { credential } = await t.f.login('bearer');
    await t.addSpeaker('held-room');
    await t.players.join(1, 'held-room');
    const player = t.players.get(1);
    await player.queueAddReferences(
      t.songs.map((song) => ({ kind: 'song', id: song.id })),
    );
    await player.play();
    await t.persistence.drain();
    await t.read('/api/v1/me', credential);
    await original(async () => {});
    engine.exclusive = (fn) =>
      original((q) =>
        fn({
          ...q,
          async run(sql) {
            if (sql === 'COMMIT') {
              held.resolve();
              await release.promise;
            }
            await q.run(sql);
          },
        })
      );
    write = t.f.store.state.set('held.control', 'saved');
    await held.promise;
    const players = await whileCommitHeld(
      t.f.get('/api/v1/players', credential),
    );
    assertEquals(players.status, 200);
    await players.body?.cancel();
    const me = await whileCommitHeld(t.f.get('/api/v1/me', credential));
    assertEquals(me.status, 200);
    assertEquals((await me.json()).me.id, t.f.admin.id);
    for (const name of ['pause', 'play', 'next', 'seek'] as const) {
      let entered = false;
      const command = player[name];
      // Observe the real owner, preserving its operation and state transition.
      Object.defineProperty(player, name, {
        value: function observeCommand(...args: unknown[]) {
          entered = true;
          return Reflect.apply(command, player, args);
        },
        configurable: true,
        writable: true,
      });
      try {
        await whileCommitHeld(
          t.command(
            `/api/v1/players/1/${name}`,
            'POST',
            credential,
            name === 'seek' ? { positionMs: 100 } : {},
          ),
        );
        assert(entered, `${name} never reached playback`);
      } finally {
        Object.defineProperty(player, name, { value: command });
      }
    }
    assertEquals(await t.f.store.state.get('held.control'), null);
    release.resolve();
    await write;
    assertEquals(await t.f.store.state.get('held.control'), 'saved');
  } finally {
    release.resolve();
    await write;
    engine.exclusive = original;
    await t.close();
  }
});

Deno.test('speaker transfer checks the observed owner atomically', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const from = String((await t.players.create('Kitchen')).id);
    const left = String((await t.players.create('Office')).id);
    const right = String((await t.players.create('Library')).id);
    const speaker = '/api/v1/speakers/room';
    const member = (id: string) => `/api/v1/players/${id}/speakers/room`;
    const owner = async () =>
      (await t.read(speaker, credential)).speaker.playerId;
    const put = (id: string, body?: unknown) =>
      t.f.json(member(id), 'PUT', body, credential);
    const conflict = async (response: Response, owner: string | null) => {
      assertEquals(response.status, 409, await response.clone().text());
      const { code, details } = await response.json();
      assertEquals({ code, details }, {
        code: 'speaker_owner_conflict',
        details: { owner },
      });
    };
    await t.addSpeaker('room');
    await conflict(await put(left, { expectedOwner: from }), null);
    assertEquals(await owner(), null);
    const initial = await put(from, { expectedOwner: null });
    assertEquals(initial.status, 200, await initial.text());
    await conflict(await put(left, { expectedOwner: null }), from);
    assertEquals(await owner(), from);

    const targets = [left, right];
    const results = await Promise.all(
      targets.map((id) => put(id, { expectedOwner: from })),
    );
    assertEquals(results.map((r) => r.status).sort(), [200, 409]);
    const winner = targets[results.findIndex((r) => r.ok)];
    await conflict(results.find((r) => !r.ok)!, winner);
    await results.find((r) => r.ok)!.body?.cancel();
    assertEquals(await owner(), winner);
    assertEquals(
      [from, ...targets].filter((id) => t.players.members(Number(id)).length),
      [winner],
    );
    await t.persistence.drain();
    assertEquals(
      (await t.f.store.speakers.loadMemberships()).map((row) =>
        String(row.playerId)
      ),
      [winner],
    );

    for (const expectedOwner of [1, '', '01', {}]) {
      const invalid = await put(from, { expectedOwner });
      assertEquals(invalid.status, 400);
      const { code, details } = await invalid.json();
      assertEquals({ code, details }, {
        code: 'invalid_field',
        details: { field: 'expectedOwner' },
      });
    }
    assertEquals(await owner(), winner);
    const legacy = await t.f.request(member(from), {
      method: 'PUT',
      headers: { Authorization: `Bearer ${credential}` },
    });
    assertEquals(legacy.status, 200, await legacy.text());
    assertEquals(await owner(), from);
  } finally {
    await t.close();
  }
});

Deno.test('player PATCH leaves every field unchanged when shuffle is superseded', async () => {
  const t = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const getTyped = t.f.state.getTyped;
  let request: Promise<Response> | undefined;
  try {
    const { credential } = await t.f.login('bearer');
    const path = '/api/v1/players/1';
    const before = (await t.read(path, credential)).player;
    t.f.state.getTyped = async function loadShuffleMethod(key) {
      if (key === 'playback.shuffleMethod') {
        entered.resolve();
        await release.promise;
      }
      return getTyped(key);
    };
    request = t.f.json(path, 'PATCH', {
      name: 'Study',
      repeat: 'all',
      isConsumeEnabled: true,
      isShuffleEnabled: true,
      crossfadeMs: 1000,
    }, credential);
    await Promise.race([
      entered.promise,
      request.then(function unexpectedResponse(response) {
        throw new Error(`PATCH did not load settings: ${response.status}`);
      }),
    ]);
    // An independent command supersedes shuffle without changing the fields.
    await t.players.get(1).stop();
    release.resolve();
    await error(await request, 409, 'playback_cancelled');
    assertUnchangedStoppedPlayer(
      (await t.read(path, credential)).player,
      before,
    );
  } finally {
    release.resolve();
    t.f.state.getTyped = getTyped;
    await request?.catch(() => {});
    await t.close();
  }
});

Deno.test('player PATCH leaves modes unchanged on a name conflict', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    await t.players.create('Study');
    const path = '/api/v1/players/1';
    const before = (await t.read(path, credential)).player;
    await error(
      await t.f.json(path, 'PATCH', {
        name: 'study',
        repeat: 'all',
        isConsumeEnabled: true,
        isShuffleEnabled: true,
        crossfadeMs: 1000,
      }, credential),
      409,
      'name_conflict',
    );
    assertUnchangedStoppedPlayer(
      (await t.read(path, credential)).player,
      before,
    );
  } finally {
    await t.close();
  }
});

Deno.test('player PATCH applies and saves every field before invalidating each aspect once', async () => {
  const t = await setup();
  const saveChanges = t.f.store.players.saveChanges;
  const fields = {
    name: 'Study',
    repeat: 'all',
    consume: true,
    shuffle: true,
    crossfadeMs: 1000,
  };
  function patchedFields(
    { name, repeat, consume, shuffle, crossfadeMs }: typeof fields,
  ) {
    return { name, repeat, consume, shuffle, crossfadeMs };
  }
  try {
    const { credential } = await t.f.login('bearer');
    const events: { type: string; changes: typeof fields }[] = [];
    const unsubscribe = t.f.notify.subscribe(function observePatch(types) {
      const { name } = t.players.list()[0];
      const changes = patchedFields({ name, ...t.players.get(1).playerView() });
      for (const type of types) events.push({ type, changes });
    });
    const saves: Parameters<typeof saveChanges>[0][] = [];
    t.f.store.players.saveChanges = function captureSave(changes) {
      saves.push(changes);
      return saveChanges(changes);
    };
    try {
      const { consume, shuffle, ...otherFields } = fields;
      const wireFields = {
        ...otherFields,
        isConsumeEnabled: consume,
        isShuffleEnabled: shuffle,
      };
      const { player } = await t.command(
        '/api/v1/players/1',
        'PATCH',
        credential,
        wireFields,
        200,
      );
      assertEquals({
        name: player.name,
        repeat: player.repeat,
        crossfadeMs: player.crossfadeMs,
        isConsumeEnabled: player.isConsumeEnabled,
        isShuffleEnabled: player.isShuffleEnabled,
      }, wireFields);
    } finally {
      unsubscribe();
    }
    assertEquals(
      events.sort((a, b) => a.type.localeCompare(b.type)),
      [
        'nowPlaying',
        'options',
        'player',
        'players',
        'queue',
      ].map((type) => ({ type, changes: fields })),
    );
    await t.persistence.drain();
    assertEquals(saves.length, 1);
    const [row] = await t.f.store.players.list();
    const state = await t.f.store.playback.loadPlayerState(row.id);
    assert(state);
    assertEquals(patchedFields({ ...row, ...state }), fields);
  } finally {
    t.f.store.players.saveChanges = saveChanges;
    await t.close();
  }
});

Deno.test('membership, queue copy and linked volume succeed once while their whole save batches recover in order', async () => {
  const t = await setup();
  let fail = false;
  const original = t.f.store.players.saveChanges;
  const attempts: Parameters<typeof original>[0][] = [];
  try {
    const { credential } = await t.f.login('bearer');
    const kitchen = await t.players.create('Kitchen');
    await t.addSpeaker('receipt-speaker');
    await t.players.get(1).queueAdd(t.songs);
    await t.persistence.drain();
    const before = await t.f.store.playback.loadQueue(kitchen.id);
    t.f.store.players.saveChanges = async (changes) => {
      attempts.push(structuredClone(changes));
      if (fail) throw new Error('published storage unavailable');
      await original(changes);
    };
    fail = true;
    await t.command(
      `/api/v1/players/${kitchen.id}/speakers/receipt-speaker`,
      'PUT',
      credential,
      {},
      200,
    );
    await t.command('/api/v1/players/1/queue/copy/add', 'POST', credential, {
      targetPlayerId: String(kitchen.id),
    });
    await t.command(`/api/v1/players/${kitchen.id}/volume`, 'PUT', credential, {
      volume: 60,
    }, 200);
    const runtime = t.players.get(kitchen.id).queueView();
    assertEquals(runtime.items.length, t.songs.length);
    assertEquals(t.outputs.get('receipt-speaker')!.playerId, kitchen.id);
    assertEquals(t.outputs.get('receipt-speaker')!.volume, 52);
    assertEquals(
      (await t.read(`/api/v1/players/${kitchen.id}`, credential)).player.volume,
      60,
    );
    const unhealthy = await t.f.request('/_/health');
    assertEquals(unhealthy.status, 503);
    assertEquals(await unhealthy.json(), {
      ok: false,
      persistence: { pendingWrites: 3 },
    });
    assertEquals(
      (await t.f.store.playback.loadQueue(kitchen.id)).items,
      before.items,
    );
    assertEquals(
      (await t.f.store.speakers.loadMemberships())[0].playerId,
      null,
    );
    assert(attempts.length >= 3);
    assert(
      attempts.every((batch) =>
        JSON.stringify(batch) === JSON.stringify(attempts[0])
      ),
    );
    const retryStart = attempts.length;
    fail = false;
    await t.persistence.drain();
    assertEquals(attempts.length, retryStart + 3);
    const [membership, copy, volume] = attempts.slice(retryStart);
    assertEquals(membership, attempts[0]);
    assertEquals(membership.outputs![0].playerId, kitchen.id);
    assertEquals(membership.outputs![0].volume, 42);
    assertEquals(
      copy.players!.find((p) => p.playerId === kitchen.id)!.queue!.items.map((
        e,
      ) => e.id),
      runtime.items.map((e) => e.id),
    );
    assertEquals(volume.players![0].volume, 60);
    assertEquals(volume.outputs![0].volume, 52);
    assertEquals(
      (await t.f.store.playback.loadQueue(kitchen.id)).items.map((e) => e.id),
      runtime.items.map((e) => e.id),
    );
    assertEquals(t.players.get(kitchen.id).queueView(), runtime);
    assertEquals(
      (await t.f.store.players.list()).find((p) => p.id === kitchen.id)!.volume,
      60,
    );
    assertEquals((await t.f.store.speakers.loadAdopted())[0].volume, 52);
    assertEquals(
      (await t.f.store.speakers.loadMemberships())[0].playerId,
      kitchen.id,
    );
    const healthy = await t.f.request('/_/health');
    assertEquals(healthy.status, 200);
    assertEquals(await healthy.json(), { ok: true });
  } finally {
    fail = false;
    await t.close();
  }
});

Deno.test('volume HTTP moves only linked members, clips and persists absolute levels for cookie and Bearer users', async () => {
  const t = await setup();
  try {
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential } = await t.f.login(mode, 'member', 'password-member');
      const base = `${mode === 'cookie' ? '' : '/_melofon'}/api/v1`;
      const { player } = await t.command(
        `${base}/players`,
        'POST',
        credential,
        {
          name: `Volume ${mode}`,
        },
        201,
      );
      const path = `${base}/players/${player.id}`;
      const corePlayer = t.players.get(Number(player.id));
      const ids = ['a', 'b', 'unlinked', 'free', 'temporary'].map((s) =>
        `${mode}-${s}`
      );
      for (const id of ids) await t.addSpeaker(id, 'Test', id !== ids[4]);
      const speakerVolume = (id: string, volume: number) =>
        t.command(`${base}/speakers/${id}/volume`, 'PUT', credential, {
          volume,
        }, 200);
      const playerVolume = (volume: number) =>
        t.command(`${path}/volume`, 'PUT', credential, { volume }, 200);
      const link = (id: string, linked: boolean) =>
        t.command(
          `${path}/speakers/${id}`,
          'PATCH',
          credential,
          { isLinked: linked },
          200,
        );
      const levels = async () => {
        const list = await t.read(`${base}/speakers`, credential);
        return ids.map((id) =>
          list.speakers.find((s: { id: string }) => s.id === id).volume
        );
      };
      await playerVolume(40);
      for (const id of [ids[0], ids[1], ids[2], ids[4]]) {
        await t.command(`${path}/speakers/${id}`, 'PUT', credential, {}, 200);
      }
      for (const [index, value] of [40, 20, 35, 15, 10].entries()) {
        await speakerVolume(ids[index], value);
      }
      assertEquals((await t.read(path, credential)).player.volume, 40);
      await link(ids[2], false);
      await playerVolume(60);
      assertEquals(await levels(), [60, 40, 35, 15, 30]);
      assertEquals(t.players.get(1).playerView().volume, 50);
      assertEquals(
        corePlayer.lastCommand()!.source.user,
        'member',
      );
      assertEquals(
        corePlayer.lastCommand()!.source.via,
        'melofon',
      );
      await speakerVolume(ids[0], 90);
      assertEquals((await t.read(path, credential)).player.volume, 60);
      assertEquals(await levels(), [90, 40, 35, 15, 30]);
      await playerVolume(100);
      assertEquals(await levels(), [100, 80, 35, 15, 70]);
      await playerVolume(0);
      assertEquals(await levels(), [0, 0, 35, 15, 0]);
      await speakerVolume(ids[0], 25);
      await playerVolume(0);
      assertEquals(await levels(), [0, 0, 35, 15, 0]);
      await link(ids[2], true);
      assertEquals(await levels(), [0, 0, 35, 15, 0]);
      await playerVolume(10);
      assertEquals(await levels(), [10, 10, 45, 15, 10]);
      await link(ids[1], false);
      const detail = (await t.read(path, credential)).player;
      assertEquals(
        detail.speakers.find((s: { id: string }) => s.id === ids[1]).isLinked,
        false,
      );
      await t.persistence.drain();
      assertEquals(
        (await t.f.store.players.list()).find((p) =>
          String(p.id) === player.id
        )!
          .volume,
        10,
      );
      const saved = { outputs: await t.f.store.speakers.loadAdopted() };
      for (const [index, value] of [10, 10, 45, 15].entries()) {
        assertEquals(
          saved.outputs.find((s) => s.id === ids[index])!.volume,
          value,
        );
      }
      assertEquals(
        (await t.f.store.speakers.loadMemberships()).find((s) =>
          s.speakerId === ids[1]
        )!.linked,
        false,
      );
      assert(
        !saved.outputs.some((s) => s.id === ids[4]),
        'temporary volume does not adopt',
      );
      await t.command(
        `${base}/players/1/speakers/${ids[1]}`,
        'PUT',
        credential,
        {},
        200,
      );
      assertEquals(
        t.outputs.get(ids[1])!.linked,
        true,
        'joining resets linking',
      );
      assertEquals(t.outputs.get(ids[1])!.volume, 10);
    }
  } finally {
    await t.close();
  }
});

Deno.test('volume and linking HTTP validate bodies, ownership, authentication and Origin before mutation', async () => {
  const t = await setup();
  try {
    const other = await t.players.create('Other');
    for (const id of ['owned', 'foreign', 'free']) await t.addSpeaker(id);
    await t.players.join(1, 'owned');
    await t.players.join(other.id, 'foreign');
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential } = await t.f.login(mode, 'member', 'password-member');
      const routes = [
        {
          path: '/api/v1/players/1/volume',
          method: 'PUT',
          valid: { volume: 60 },
        },
        {
          path: '/api/v1/speakers/owned/volume',
          method: 'PUT',
          valid: { volume: 60 },
        },
        {
          path: '/api/v1/players/1/speakers/owned',
          method: 'PATCH',
          valid: { isLinked: false },
        },
      ];
      const before = [
        t.players.get(1).playerView(),
        t.outputs.list(),
        t.players.get(1).lastCommand(),
        t.outputs.lastCommand(),
      ];
      for (const { path, method, valid } of routes) {
        await error(
          await t.f.json(path, method, valid),
          401,
          'unauthenticated',
        );
        await error(
          await t.f.json(path, method, valid, credential, 'http://other.home'),
          403,
          'origin',
        );
        const invalid = method === 'PATCH'
          ? [{}, { isLinked: null }, { isLinked: 0 }, { isLinked: 'false' }]
          : [
            {},
            ...[null, '40', true, -1, 101, 1.5, 1e100].map((volume) => ({
              volume,
            })),
          ];
        for (const body of invalid) {
          await error(
            await t.f.json(path, method, body, credential),
            400,
            'invalid_field',
          );
        }
        await error(
          await t.f.json(path, method, { ...valid, extra: true }, credential),
          400,
          'unknown_field',
        );
        for (const body of [[], null, 'not an object']) {
          const response = await t.f.json(path, method, body, credential);
          assertEquals(response.status, 400);
          await response.body?.cancel();
        }
      }
      for (const id of ['0', '01', '-1', 'bad', '9007199254740992', '9999']) {
        await error(
          await t.f.json(
            `/api/v1/players/${id}/volume`,
            'PUT',
            { volume: 20 },
            credential,
          ),
          404,
          'not_found',
        );
        await error(
          await t.f.json(`/api/v1/players/${id}/speakers/owned`, 'PATCH', {
            isLinked: false,
          }, credential),
          404,
          'not_found',
        );
      }
      for (const id of ['foreign', 'free', 'missing']) {
        await error(
          await t.f.json(`/api/v1/players/1/speakers/${id}`, 'PATCH', {
            isLinked: false,
          }, credential),
          404,
          'not_found',
        );
      }
      await error(
        await t.f.json(
          '/api/v1/speakers/missing/volume',
          'PUT',
          { volume: 20 },
          credential,
        ),
        404,
        'not_found',
      );
      assertEquals([
        t.players.get(1).playerView(),
        t.outputs.list(),
        t.players.get(1).lastCommand(),
        t.outputs.lastCommand(),
      ], before);
    }
  } finally {
    await t.close();
  }
});

Deno.test('volume HTTP acknowledges published speaker preferences and exposes whole-batch save recovery without adopting temporary speakers', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    await t.addSpeaker('saved-volume');
    await t.addSpeaker('temporary-volume', 'Test', false);
    const save = t.f.store.players.saveChanges;
    const batches: Parameters<typeof save>[0][] = [];
    let fail = true;
    t.f.store.players.saveChanges = async (changes) => {
      batches.push(structuredClone(changes));
      if (fail) throw new Error('volume write unavailable');
      await save(changes);
    };
    await t.command('/api/v1/speakers/saved-volume/volume', 'PUT', credential, {
      volume: 27,
    }, 200);
    assertEquals(
      (await t.read('/api/v1/speakers/saved-volume', credential)).speaker
        .volume,
      27,
    );
    const degraded = await t.f.request('/_/health');
    assertEquals(degraded.status, 503);
    assertEquals(await degraded.json(), {
      ok: false,
      persistence: { pendingWrites: 1 },
    });
    assertEquals(
      (await t.f.store.speakers.loadAdopted()).find((s) =>
        s.id === 'saved-volume'
      )!.volume,
      42,
    );
    await t.command(
      '/api/v1/speakers/temporary-volume/volume',
      'PUT',
      credential,
      { volume: 19 },
      200,
    );
    assertEquals(
      (await t.read('/api/v1/speakers/temporary-volume', credential)).speaker
        .volume,
      19,
    );
    fail = false;
    await t.persistence.drain();
    assertEquals(batches.length, 2);
    assertEquals(batches[1], batches[0]);
    assertEquals(
      (await t.f.store.speakers.loadAdopted()).find((s) =>
        s.id === 'saved-volume'
      )!.volume,
      27,
    );
    const healthy = await t.f.request('/_/health');
    assertEquals(healthy.status, 200);
    assertEquals(await healthy.json(), { ok: true });
    await t.command('/api/v1/speakers/saved-volume/volume', 'PUT', credential, {
      volume: 29,
    }, 200);
    assertEquals(
      (await t.f.store.speakers.loadAdopted()).find((s) =>
        s.id === 'saved-volume'
      )!.volume,
      29,
    );
    assert(!t.outputs.lifetime('temporary-volume').adopted);
  } finally {
    await t.close();
  }
});

Deno.test('a second user socket sees HTTP volume keys and link invalidations and refetches the resulting levels', async () => {
  const t = await setup();
  let ws: WebSocket | undefined;
  try {
    const actor = await t.f.login('cookie');
    const observer = await t.f.login('bearer', 'member', 'password-member');
    const player = await t.players.create('Volume socket');
    await t.addSpeaker('socket-volume');
    await t.players.join(player.id, 'socket-volume');
    const frames: { type: string; events?: Record<string, Invalidation> }[] =
      [];
    ws = new WebSocket(t.f.origin.replace('http:', 'ws:') + '/api/v1/events', {
      headers: {
        Authorization: `Bearer ${observer.credential}`,
        Origin: t.f.origin,
      },
    });
    ws.onmessage = (event) => frames.push(JSON.parse(String(event.data)));
    await waitFor(() => frames.some((f) => f.type === 'hello'));
    frames.length = 0;
    const path = `/api/v1/players/${player.id}`;
    const changed = async (volume: boolean) => {
      await waitFor(() =>
        frames.some((f) => f.events?.speakers) &&
        (!volume ||
          frames.some((f) =>
            f.events?.players?.aspects.includes('volume') &&
            f.events.players.ids.includes(String(player.id))
          ))
      );
      assert(
        !frames.some((f) =>
          f.events?.players?.aspects.includes('volume') &&
          f.events.players.ids.includes('1')
        ),
      );
      frames.length = 0;
    };
    await t.command(
      `${path}/volume`,
      'PUT',
      actor.credential,
      { volume: 60 },
      200,
    );
    await changed(true);
    assertEquals((await t.read(path, observer.credential)).player.volume, 60);
    assertEquals(
      (await t.read('/api/v1/speakers/socket-volume', observer.credential))
        .speaker.volume,
      52,
    );
    await t.command(
      `${path}/speakers/socket-volume`,
      'PATCH',
      actor.credential,
      { isLinked: false },
      200,
    );
    await changed(false);
    assertEquals(
      (await t.read(path, observer.credential)).player.speakers[0].isLinked,
      false,
    );
    await t.command(
      '/api/v1/speakers/socket-volume/volume',
      'PUT',
      actor.credential,
      { volume: 22 },
      200,
    );
    await changed(true);
    assertEquals(
      (await t.read('/api/v1/speakers/socket-volume', observer.credential))
        .speaker.volume,
      22,
    );
    assertEquals((await t.read(path, observer.credential)).player.volume, 60);
    await t.command(
      `${path}/speakers/socket-volume`,
      'PATCH',
      actor.credential,
      { isLinked: true },
      200,
    );
    await changed(false);
    assertEquals(
      (await t.read(path, observer.credential)).player.speakers[0].isLinked,
      true,
    );
  } finally {
    if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
    if (ws) await waitFor(() => ws!.readyState === WebSocket.CLOSED);
    await t.close();
  }
});

Deno.test('queue copy HTTP replaces the other queue with new ids, bookmark and modes without touching the playing source', async () => {
  const t = await setup();
  try {
    const { credential, body } = await t.f.login(
      'cookie',
      'member',
      'password-member',
    );
    const home = t.players.get(1);
    const kitchen = await t.players.create('Kitchen');
    const target = t.players.get(kitchen.id);
    await t.addSpeaker('copy-source');
    await t.players.join(1, 'copy-source');
    const entries = await home.queueAdd([t.songs[0], t.songs[1], t.songs[0]], {
      play: true,
    });
    await home.next();
    await home.seek({ positionMs: 300 });
    home.setRepeat('single');
    home.setConsume(true);
    target.setShuffle(true);
    target.setVolume({ volume: 31 });
    await target.queueAdd([t.songs[0]]);
    const before = home.playerView();
    const queue = home.queueView();
    const lease = home.openSource(before.current!.id, before.generation)!;
    const version = target.queueView().version;
    await t.command(
      '/api/v1/players/1/queue/copy/replace',
      'POST',
      credential,
      {
        targetPlayerId: String(kitchen.id),
        expectedVersion: version,
      },
    );
    const copied = await t.read(
      `/api/v1/players/${kitchen.id}/queue?view=all`,
      credential,
    );
    const state =
      (await t.read(`/api/v1/players/${kitchen.id}`, credential)).player;
    assertEquals(
      copied.items.map((e: { reference: unknown }) => e.reference),
      queue.items.map((e) => e.reference),
    );
    assertEquals(
      new Set([
        ...entries.map((e) => String(e.id)),
        ...copied.items.map((e: { entryId: string }) => e.entryId),
      ]).size,
      6,
    );
    assert(copied.version > version);
    assertEquals([
      state.current.entryId,
      state.positionMs,
      state.repeat,
      state.isConsumeEnabled,
      state.state,
      state.isShuffleEnabled,
    ], [
      copied.items[1].entryId,
      before.itemProgressMs,
      'single',
      true,
      'paused',
      true,
    ]);
    assertEquals(target.playerView().volume, 31);
    assertEquals(home.playerView(), before);
    assertEquals(home.queueView(), queue);
    assert(!lease.signal.aborted);
    for (const playback of [home, target]) {
      assertEquals(playback.lastCommand()!.kind, 'queueCopy');
      assertEquals(playback.lastCommand()!.source.user, 'member');
      assertEquals(playback.serverNowPlayingView()!.commander, {
        id: body.me.id,
        username: 'member',
      });
    }
    await t.persistence.drain();
    assertEquals(
      (await t.f.store.playback.loadQueue(1)).items.map((e) => e.id),
      entries.map((e) => e.id),
    );
    const saved = await t.f.store.playback.loadQueue(kitchen.id);
    const bookmark = await t.f.store.playback.loadPlayerState(kitchen.id);
    assertEquals(
      saved.items.map((e) => String(e.id)),
      copied.items.map((e: { entryId: string }) => e.entryId),
    );
    assertEquals([
      bookmark!.currentIndex,
      bookmark!.positionMs,
      bookmark!.repeat,
      bookmark!.consume,
    ], [1, before.itemProgressMs, 'single', true]);
  } finally {
    await t.close();
  }
});

Deno.test('queue copy HTTP replace preserves destination play or pause, starts on request and handles stopped and empty sources', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    const kitchen = await t.players.create('Kitchen');
    const target = t.players.get(kitchen.id);
    for (
      const [id, name] of [[1, 'copy-from'], [kitchen.id, 'copy-to']] as const
    ) {
      await t.addSpeaker(name);
      await t.players.join(id, name);
    }
    await home.queueAdd(t.songs, { play: true });
    await home.next();
    await home.seek({ positionMs: 200 });
    home.pause();
    await target.queueAdd(t.songs, { play: true });
    const path = '/api/v1/players/1/queue/copy/replace';
    for (
      const [paused, startPlaying] of [[false, false], [true, false], [
        true,
        true,
      ]]
    ) {
      if (paused) target.pause();
      const old = target.playerView();
      const lease = paused
        ? null
        : target.openSource(old.current!.id, old.generation);
      await t.command(path, 'POST', credential, {
        targetPlayerId: String(kitchen.id),
        startPlaying,
      });
      const state =
        (await t.read(`/api/v1/players/${kitchen.id}`, credential)).player;
      assertEquals([state.state, state.positionMs, state.current.song.id], [
        startPlaying || !paused ? 'playing' : 'paused',
        200,
        t.songs[1].id,
      ]);
      if (lease) assert(lease.signal.aborted);
      assertEquals(home.playerView().state, 'pause');
    }
    home.queueClear();
    await home.queueAdd(t.songs);
    await t.command(path, 'POST', credential, {
      targetPlayerId: String(kitchen.id),
    });
    assertEquals([
      target.playerView().state,
      target.playerView().current!.reference,
    ], ['play', { kind: 'song', id: t.songs[0].id }]);
    target.stop();
    await t.command(path, 'POST', credential, {
      targetPlayerId: String(kitchen.id),
    });
    assertEquals([target.playerView().state, target.playerView().current], [
      'stop',
      null,
    ]);
    home.queueClear();
    await t.command(path, 'POST', credential, {
      targetPlayerId: String(kitchen.id),
      startPlaying: true,
    });
    assertEquals(target.queueView().items, []);
    assertEquals([target.playerView().state, target.playerView().current], [
      'stop',
      null,
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('queue copy HTTP adds the whole ordered queue at end, next or position preserving destination state unless starting', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const home = t.players.get(1);
    const kitchen = await t.players.create('Kitchen');
    const target = t.players.get(kitchen.id);
    await home.queueAddSources([
      {
        reference: { kind: 'url', url: 'http://radio.home/live' },
        facts: {
          kind: 'web',
          url: 'http://radio.home/live',
          mode: 'live',
          seekable: false,
          title: 'Radio',
          artistName: null,
          durationMs: null,
          streamTitle: null,
          streamUrl: null,
        },
      },
    ]);
    await home.queueAdd([t.songs[1], t.songs[1]]);
    home.setRepeat('single');
    home.setConsume(true);
    const sourceQueue = home.queueView();
    const sourceState = home.playerView();
    await t.addSpeaker('copy-add');
    await t.players.join(kitchen.id, 'copy-add');
    const path = '/api/v1/players/1/queue/copy/add';
    for (
      const [where, at] of [['end', 2], ['next', 1], [{ position: 0 }, 0], [{
        position: 999,
      }, 2]] as const
    ) {
      const old = await target.queueAdd(t.songs, { clear: true, play: true });
      const state = target.playerView();
      const lease = target.openSource(state.current!.id, state.generation)!;
      await t.command(path, 'POST', credential, {
        targetPlayerId: String(kitchen.id),
        where,
      });
      const queue = await t.read(
        `/api/v1/players/${kitchen.id}/queue?view=all`,
        credential,
      );
      const expected = [
        ...old.slice(0, at),
        ...sourceQueue.items,
        ...old.slice(at),
      ];
      assertEquals(
        queue.items.map((e: { reference: unknown }) => e.reference),
        expected.map((e) => e.reference),
      );
      assertEquals(target.playerView(), state);
      assert(!lease.signal.aborted);
      assertEquals([target.playerView().repeat, target.playerView().consume], [
        'off',
        false,
      ]);
      assertEquals(
        new Set(queue.items.map((e: { entryId: string }) => e.entryId)).size,
        5,
      );
    }
    await t.command(path, 'POST', credential, {
      targetPlayerId: String(kitchen.id),
      where: { position: 2 },
      startPlaying: true,
    });
    const addedState =
      (await t.read(`/api/v1/players/${kitchen.id}`, credential)).player;
    assertEquals([
      addedState.state,
      addedState.current.kind,
      addedState.positionMs,
    ], ['playing', 'url', 0]);
    assertEquals(
      target.playerView().current!.id,
      target.queueView().items[2].id,
    );
    assertEquals(home.queueView(), sourceQueue);
    assertEquals(home.playerView(), sourceState);
    await t.persistence.drain();
    assertEquals(
      (await t.f.store.playback.loadQueue(kitchen.id)).items.length,
      8,
    );
  } finally {
    await t.close();
  }
});

Deno.test('queue copy HTTP refuses invalid starts but admits disjoint AirPlay without changing the source', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    const kitchen = await t.players.create('Kitchen');
    const target = t.players.get(kitchen.id);
    await home.queueAdd(t.songs);
    await target.queueAdd(t.songs);
    await t.f.state.set('playback.queueLimit', '3');
    const unchanged = async (
      mode: string,
      body: Record<string, unknown>,
      code: string,
    ) => {
      const before = [
        home.queueView(),
        target.queueView(),
        home.playerView(),
        target.playerView(),
        home.lastCommand(),
        target.lastCommand(),
      ];
      const response = await t.f.json(
        `/api/v1/players/1/queue/copy/${mode}`,
        'POST',
        { targetPlayerId: String(kitchen.id), ...body },
        credential,
      );
      assertEquals(response.status, 409);
      const reply = await response.json();
      assertEquals(reply.code, code);
      if (code === 'queue_limit') assertEquals(reply.details.limit, 3);
      if (code === 'queue_conflict') {
        assertEquals(reply.details.version, target.queueView().version);
      }
      assertEquals([
        home.queueView(),
        target.queueView(),
        home.playerView(),
        target.playerView(),
        home.lastCommand(),
        target.lastCommand(),
      ], before);
    };
    await unchanged('add', {}, 'queue_limit');
    await unchanged('replace', { expectedVersion: 999 }, 'queue_conflict');
    await unchanged('replace', { startPlaying: true }, 'no_target');
    await t.f.state.set('playback.queueLimit', '10');
    for (
      const [id, name] of [[1, 'air-from'], [kitchen.id, 'air-to']] as const
    ) {
      await t.addSpeaker(name, 'AirPlay');
      await t.players.join(id, name);
    }
    await home.play();
    const old = home.playerView();
    const lease = home.openSource(old.current!.id, old.generation)!;
    for (const mode of ['replace', 'add']) {
      await t.command(
        `/api/v1/players/1/queue/copy/${mode}`,
        'POST',
        credential,
        {
          targetPlayerId: String(kitchen.id),
          startPlaying: true,
        },
      );
      assertEquals(target.playerView().state, 'play');
      assertEquals(home.playerView(), old);
    }
    assert(!lease.signal.aborted);
    await t.command(
      '/api/v1/players/1/queue/copy/replace',
      'POST',
      credential,
      { targetPlayerId: String(kitchen.id) },
    );
    assertEquals(home.playerView(), old);
    assertEquals(target.playerView().state, 'play');
    assert(!lease.signal.aborted);
    await home.queueAdd(t.songs);
    await t.f.state.set('playback.queueLimit', '3');
    await unchanged('replace', {}, 'queue_limit');
  } finally {
    await t.close();
  }
});

Deno.test('queue copy HTTP validates both actions, authentication, Origin and target identity without mutation', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const kitchen = await t.players.create('Kitchen');
    const home = t.players.get(1);
    const target = t.players.get(kitchen.id);
    await home.queueAdd(t.songs);
    const before = [
      home.queueView(),
      target.queueView(),
      home.lastCommand(),
      target.lastCommand(),
    ];
    for (const mode of ['replace', 'add']) {
      const path = `/api/v1/players/1/queue/copy/${mode}`;
      for (
        const body of [
          {},
          { targetPlayerId: kitchen.id },
          { targetPlayerId: 0 },
          { targetPlayerId: 2.5 },
          { targetPlayerId: null },
          { targetPlayerId: String(kitchen.id), startPlaying: 1 },
          { targetPlayerId: String(kitchen.id), expectedVersion: -1 },
          { targetPlayerId: String(kitchen.id), expectedVersion: '1' },
          { targetPlayerId: String(kitchen.id), extra: true },
        ]
      ) {
        const response = await t.f.json(path, 'POST', body, credential);
        assertEquals(response.status, 400, await response.clone().text());
        await response.body?.cancel();
      }
      await error(
        await t.f.json(path, 'POST', { targetPlayerId: '1' }, credential),
        400,
        'same_player',
      );
      await error(
        await t.f.json(path, 'POST', { targetPlayerId: '999' }, credential),
        404,
        'not_found',
      );
      await error(
        await t.f.json(path.replace('/1/', '/999/'), 'POST', {
          targetPlayerId: String(kitchen.id),
        }, credential),
        404,
        'not_found',
      );
      await error(
        await t.f.json(path, 'POST', { targetPlayerId: String(kitchen.id) }),
        401,
        'unauthenticated',
      );
      const foreign = await t.f.json(
        path,
        'POST',
        { targetPlayerId: String(kitchen.id) },
        credential,
        'http://foreign.home',
      );
      assertEquals(foreign.status, 403);
      await foreign.body?.cancel();
    }
    for (
      const where of ['bad', -1, { position: -1 }, { position: '0' }, {
        position: 1,
        extra: true,
      }]
    ) {
      const response = await t.f.json(
        '/api/v1/players/1/queue/copy/add',
        'POST',
        { targetPlayerId: String(kitchen.id), where },
        credential,
      );
      assertEquals(response.status, 400);
      await response.body?.cancel();
    }
    const response = await t.f.json(
      '/api/v1/players/1/queue/copy/replace',
      'POST',
      { targetPlayerId: String(kitchen.id), where: 'end' },
      credential,
    );
    await error(response, 400, 'unknown_field');
    assertEquals([
      home.queueView(),
      target.queueView(),
      home.lastCommand(),
      target.lastCommand(),
    ], before);
    const copied = await t.f.json(
      '/_melofon/api/v1/players/1/queue/copy/add',
      'POST',
      { targetPlayerId: String(kitchen.id) },
      credential,
    );
    assertEquals(copied.status, 204, await copied.text());
  } finally {
    await t.close();
  }
});

Deno.test('queue copy HTTP snapshots source without cancelling it and rejects stale destination after slow preparation', async () => {
  let release!: () => void, entered!: () => void;
  let barrier: Promise<void> | undefined;
  const t = await setup(async () => {
    if (barrier) {
      entered();
      await barrier;
    }
  });
  try {
    const { credential } = await t.f.login('bearer');
    const kitchen = await t.players.create('Kitchen');
    const home = t.players.get(1), target = t.players.get(kitchen.id);
    await t.addSpeaker('snapshot-from');
    await t.players.join(1, 'snapshot-from');
    await t.addSpeaker('snapshot-to');
    await t.players.join(kitchen.id, 'snapshot-to');
    const media = {
      reference: { kind: 'url' as const, url: 'http://radio.home/live' },
      facts: {
        kind: 'web' as const,
        url: 'http://radio.home/live',
        mode: 'live' as const,
        seekable: false,
        title: 'Live',
        artistName: null,
        durationMs: null,
        streamTitle: null,
        streamUrl: null,
      },
    };
    await home.queueAddSources([media], { play: true });
    await target.queueAddSources([media], { play: true });
    const oldSource = home.playerView();
    const fromLease = home.openSource(
      oldSource.current!.id,
      oldSource.generation,
    )!;
    const oldTarget = target.playerView();
    const toLease = target.openSource(
      oldTarget.current!.id,
      oldTarget.generation,
    )!;
    const last = [home.lastCommand(), target.lastCommand()];
    const ready = new Promise<void>((done) => entered = done);
    barrier = new Promise<void>((done) => release = done);
    const response = t.f.json('/api/v1/players/1/queue/copy/replace', 'POST', {
      targetPlayerId: String(kitchen.id),
      expectedVersion: target.queueView().version,
    }, credential);
    await ready;
    assert(
      home.reportSourceMetadata(fromLease, { streamTitle: 'New source title' }),
    );
    assert(
      target.reportSourceMetadata(toLease, {
        streamTitle: 'New destination title',
      }),
    );
    release();
    barrier = undefined;
    const conflict = await response;
    assertEquals(conflict.status, 409);
    assertEquals((await conflict.json()).code, 'queue_conflict');
    assertEquals([home.lastCommand(), target.lastCommand()], last);
    assertEquals(target.playerView().current!.id, oldTarget.current!.id);
    assert(!fromLease.signal.aborted);
    assert(!toLease.signal.aborted);
    await t.command('/api/v1/players/1/queue/copy/add', 'POST', credential, {
      targetPlayerId: String(kitchen.id),
    });
    assert(!fromLease.signal.aborted);
    assert(!toLease.signal.aborted);
    home.reportSourceMetadata(fromLease, { streamTitle: 'Later source title' });
    const copied = target.queueView().items[1];
    assert(copied.facts.kind === 'web');
    assertEquals(copied.facts.streamTitle, 'New source title');
    const copying = new Promise<void>((done) => entered = done);
    barrier = new Promise<void>((done) => release = done);
    const success = t.f.json('/api/v1/players/1/queue/copy/replace', 'POST', {
      targetPlayerId: String(kitchen.id),
    }, credential);
    await copying;
    assert(
      home.reportSourceMetadata(fromLease, {
        streamTitle: 'Changed during copy',
      }),
    );
    release();
    barrier = undefined;
    const done = await success;
    assertEquals(done.status, 204, await done.text());
    const detached = target.queueView().items[0];
    assert(detached.facts.kind === 'web');
    assertEquals(detached.facts.streamTitle, 'Later source title');
    assert(!fromLease.signal.aborted);
    assert(toLease.signal.aborted);
  } finally {
    release?.();
    await t.close();
  }
});

Deno.test('queue copy HTTP acknowledges applied changes and retries both command receipts and destination bookmark/queue atomically', async () => {
  for (const mode of ['replace', 'add'] as const) {
    // Only the drain below retries the failed save, however late it comes.
    const t = await setup(undefined, { set: () => ({ cancel() {} }) });
    try {
      await assertRejects(
        () =>
          t.persistence.changePlayers(() => {
            throw new Error('publication refused before applying');
          }),
        Error,
        'publication refused before applying',
      );
      const { credential } = await t.f.login('bearer');
      const kitchen = await t.players.create('Kitchen');
      const home = t.players.get(1), target = t.players.get(kitchen.id);
      await home.queueAdd(t.songs);
      await target.queueAdd([t.songs[0]]);
      await t.persistence.drain();
      const savedBefore = await t.f.store.playback.loadQueue(kitchen.id);
      const commandsBefore = (await t.f.store.players.list()).map((p) =>
        p.commandedAtMs
      );
      const saveChanges = t.f.store.players.saveChanges;
      const batches: Parameters<typeof saveChanges>[0][] = [];
      let failOnce = true;
      t.f.store.players.saveChanges = async (changes) => {
        batches.push(structuredClone(changes));
        if (failOnce) {
          failOnce = false;
          throw new Error('copy transaction write unavailable');
        }
        await saveChanges(changes);
      };
      const response = await t.f.json(
        `/api/v1/players/1/queue/copy/${mode}`,
        'POST',
        { targetPlayerId: String(kitchen.id) },
        credential,
      );
      assertEquals(response.status, 204);
      await response.body?.cancel();
      const applied = await t.read(
        `/api/v1/players/${kitchen.id}/queue?view=all`,
        credential,
      );
      assertEquals(
        applied.items.map((entry: { reference: unknown }) => entry.reference),
        [
          ...(mode === 'add' ? [{ kind: 'song', id: t.songs[0].id }] : []),
          ...t.songs.map((song) => ({ kind: 'song', id: song.id })),
        ],
      );
      const failedSave = await t.f.store.playback.loadQueue(kitchen.id);
      assertEquals(failedSave.items, savedBefore.items);
      assertEquals(failedSave.version, savedBefore.version);
      // Household ids are reserved before publication and never reused, even
      // when the later multi-player transaction must be retried.
      const [largest] = target.queueView().items.map((entry) => entry.id)
        .toSorted((a, b) => b - a);
      assert(failedSave.nextId > largest);
      assertEquals(
        (await t.f.store.players.list()).map((p) => p.commandedAtMs),
        commandsBefore,
      );
      assertEquals(batches.length, 1);
      const degraded = await t.f.request('/_/health');
      assertEquals(degraded.status, 503);
      assertEquals(await degraded.json(), {
        ok: false,
        persistence: { pendingWrites: 1 },
      });
      const batch = batches[0].players!;
      assertEquals(batch.map((p) => p.playerId).sort(), [1, kitchen.id]);
      assert(batch.every((p) => p.commandedAtMs !== undefined && p.state));
      assert(batch.find((p) => p.playerId === kitchen.id)!.queue);
      assertEquals(batch.find((p) => p.playerId === 1)!.queue, undefined);
      await t.persistence.drain();
      assertEquals(batches.length, 2);
      assertEquals(batches[1], batches[0]);
      const healthy = await t.f.request('/_/health');
      assertEquals(healthy.status, 200);
      assertEquals(await healthy.json(), { ok: true });
      assertEquals(
        (await t.f.store.playback.loadQueue(kitchen.id)).items.map((e) => e.id),
        target.queueView().items.map((e) => e.id),
      );
      assertEquals(
        (await t.f.store.players.list()).map((p) => p.commandedAtMs),
        [
          home.lastCommand()!.atMs,
          target.lastCommand()!.atMs,
        ],
      );
      assertEquals(
        (await t.read(
          `/api/v1/players/${kitchen.id}/queue?view=all`,
          credential,
        )).items,
        applied.items,
      );
    } finally {
      await t.close();
    }
  }
});

Deno.test('queue edit HTTP moves permanent occurrences without interrupting current audio and persists final positions', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'cookie',
      'member',
      'password-member',
    );
    const home = t.players.get(1);
    const other = await t.players.create('Kitchen');
    await t.players.get(other.id).queueAdd([t.songs[0]]);
    const otherBefore = t.players.get(other.id).queueView();
    await t.addSpeaker('edit-target');
    await t.players.join(1, 'edit-target');
    const entries = await home.queueAdd([
      t.songs[0],
      t.songs[0],
      t.songs[1],
      t.songs[0],
    ], { play: true });
    await home.seek({ positionMs: 4000 });
    const before = home.playerView();
    const lease = home.openSource(entries[0].id, before.generation)!;
    assert(lease);
    const path = '/api/v1/players/1/queue/items';
    const moved = await t.command(
      `${path}/${entries[0].id}`,
      'PATCH',
      credential,
      {
        position: 2,
        expectedVersion: home.queueView().version,
      },
      200,
    );
    assertEquals(Object.keys(moved), ['entry']);
    assertEquals(moved.entry.entryId, String(entries[0].id));
    assertEquals(moved.entry.position, 2);
    assertEquals(home.queueView().items.map((e) => e.id), [
      entries[1].id,
      entries[2].id,
      entries[0].id,
      entries[3].id,
    ]);
    assertEquals(home.playerView(), before);
    assert(!lease.signal.aborted);
    await t.command(`${path}/${entries[3].id}`, 'PATCH', credential, {
      position: 0,
    }, 200);
    await t.command(`${path}/${entries[1].id}`, 'PATCH', credential, {
      position: 999,
    }, 200);
    assertEquals(home.queueView().items.map((e) => e.id), [
      entries[3].id,
      entries[2].id,
      entries[0].id,
      entries[1].id,
    ]);
    await t.command(`${path}/${entries[3].id}`, 'DELETE', credential);
    await t.command(`${path}/${entries[1].id}`, 'DELETE', credential);
    assertEquals(home.playerView(), before);
    assert(!lease.signal.aborted);
    assertEquals(home.lastCommand()?.source.user, 'member');
    assertEquals(t.players.get(other.id).queueView(), otherBefore);
    await t.persistence.drain();
    const saved = await t.f.store.playback.loadQueue(1);
    assertEquals(saved.items.map((e) => e.id), [entries[2].id, entries[0].id]);
    assertEquals(saved.version, home.queueView().version);
    const state = await t.f.store.playback.loadPlayerState(1);
    assert(before.itemProgressMs > 0);
    assertEquals([state!.currentIndex, state!.positionMs], [
      1,
      before.itemProgressMs,
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('queue move HTTP returns its committed entry after a concurrent clear', async () => {
  const t = await setup();
  const home = t.players.get(1);
  const captured = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const detach = home.attachSink({
    cutoff: () => null,
    async reanchor(mapping, capture) {
      capture({
        ...mapping,
        nextEpoch: mapping.epoch + 1n,
        admittedNs: 99n,
        progress: {
          ...mapping,
          capturedNs: 99n,
          sourceFrames: 0n,
          status: 'scheduled',
          error: 'none',
        },
      });
      captured.resolve();
      await ready.promise;
    },
  });
  try {
    const { credential } = await t.f.login('bearer');
    await t.addSpeaker('move-clear-target');
    await t.players.join(1, 'move-clear-target');
    const entries = await home.queueAdd([t.songs[0], t.songs[1], t.songs[0]], {
      play: true,
    });
    const primary = home.openSource(
      entries[0].id,
      home.playerView().generation,
    );
    assert(primary && home.bindSource(primary, 1n, 1n));
    const prepared = await home.prepareNextSource(primary);
    assert(prepared.status === 'read');
    const next = prepared.read;
    assert(home.admitSource(next));
    assert(home.bindSource(next.source, 1n, 1n));
    assert(home.sourceAccepted(next.source, 353n));
    assert(home.reportSourceOutcome(next.source, 'eof'));
    assert(home.sealSource(next.source, 353n));

    const queue = '/api/v1/players/1/queue';
    const moved = t.f.json(`${queue}/items/${entries[1].id}`, 'PATCH', {
      position: 99,
    }, credential);
    await Promise.race([
      captured.promise,
      moved.then(function unexpectedResponse(response) {
        throw new Error(`PATCH returned ${response.status} before reanchor`);
      }),
    ]);
    assertEquals(home.queueView().items[2].id, entries[1].id);
    await t.command(queue, 'DELETE', credential);
    assertEquals(home.queueView().items, []);
    ready.resolve();

    const response = await moved;
    assertEquals(response.status, 200, await response.clone().text());
    const { entry } = await response.json();
    assertEquals(entry.entryId, String(entries[1].id));
    assertEquals(entry.position, 2);
    assertEquals(entry.reference, entries[1].reference);
  } finally {
    ready.resolve();
    detach();
    await t.close();
  }
});

Deno.test('queue edit HTTP removes current into its successor preserving play or pause and stops at the end', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    await t.addSpeaker('remove-target');
    await t.players.join(1, 'remove-target');
    const path = '/api/v1/players/1';
    for (const paused of [false, true]) {
      const entries = await home.queueAdd(
        [t.songs[0], t.songs[0], t.songs[1]],
        { clear: true, play: true },
      );
      home.setRepeat('single');
      home.setConsume(true);
      await home.seek({ positionMs: 5000 });
      if (paused) home.pause();
      const old = home.playerView();
      const lease = paused
        ? null
        : home.openSource(entries[0].id, old.generation);
      await t.command(
        `${path}/queue/items/${
          entries[0].id
        }?expectedVersion=${home.queueView().version}`,
        'DELETE',
        credential,
      );
      const state = (await t.read(path, credential)).player;
      assertEquals([
        state.current.entryId,
        state.positionMs,
        state.state,
        state.repeat,
        state.isConsumeEnabled,
      ], [
        String(entries[1].id),
        0,
        paused ? 'paused' : 'playing',
        'single',
        true,
      ]);
      if (lease) assert(lease.signal.aborted);
      await t.command(
        `${path}/queue/items/${entries[1].id}`,
        'DELETE',
        credential,
      );
      assertEquals(home.playerView().current!.id, entries[2].id);
      await t.command(
        `${path}/queue/items/${entries[2].id}`,
        'DELETE',
        credential,
      );
      assertEquals([
        home.playerView().state,
        home.playerView().current,
        home.playerView().itemProgressMs,
      ], ['stop', null, 0]);
    }
    const entries = await home.queueAdd(t.songs, { play: true });
    await home.play();
    await home.next();
    await t.command(
      `${path}/queue/items/${entries[1].id}`,
      'DELETE',
      credential,
    );
    assertEquals(
      home.playerView().state,
      'stop',
      'removing the tail never wraps even under repeat',
    );
    assertEquals(home.queueView().items.map((e) => e.id), [entries[0].id]);
    await t.command(`${path}/queue`, 'DELETE', credential);
    assertEquals(home.queueView().items, []);
    await t.persistence.drain();
    assertEquals((await t.f.store.playback.loadQueue(1)).items, []);
  } finally {
    await t.close();
  }
});

Deno.test('queue move HTTP resolves next against the current occurrence at apply time', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    await t.addSpeaker('edit-target');
    await t.players.join(1, 'edit-target');
    const [a, b, c, d] = await home.queueAdd(
      [t.songs[0], t.songs[0], t.songs[1], t.songs[0]],
      { play: true },
    );
    const path = '/api/v1/players/1/queue';
    const read = () => t.read(`${path}?view=all`, credential);
    const next = (id: number) =>
      t.command(
        `${path}/items/${id}`,
        'PATCH',
        credential,
        { where: 'next' },
        200,
      );
    const observed = await read();
    assertEquals(observed.currentEntryId, String(a.id));
    await home.next();
    const advanced = await read();
    assertEquals(advanced.currentEntryId, String(b.id));
    assertEquals(advanced.version, observed.version);

    const beforeMove = home.playerView();
    assertEquals((await next(d.id)).entry.position, 2);
    assertEquals(home.queueView().items.map(({ id }) => id), [
      a.id,
      b.id,
      d.id,
      c.id,
    ]);
    assertEquals((await next(a.id)).entry.position, 1);
    assertEquals(home.queueView().items.map(({ id }) => id), [
      b.id,
      a.id,
      d.id,
      c.id,
    ]);
    assertEquals((await next(b.id)).entry.position, 0);
    assertEquals(home.playerView(), beforeMove);

    home.queueClear();
    const [head, tail] = await home.queueAdd(t.songs);
    assertEquals((await read()).currentEntryId, null);
    assertEquals((await next(tail.id)).entry.position, 0);
    assertEquals(home.queueView().items.map(({ id }) => id), [
      tail.id,
      head.id,
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('play HTTP starts the named entry from its beginning whatever the player was doing', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const kitchen = await t.players.create('Kitchen');
    await t.players.get(kitchen.id).queueAdd(t.songs);
    const other = t.players.get(kitchen.id).queueView();
    await t.addSpeaker('entry');
    await t.players.join(1, 'entry');
    const home = t.players.get(1);
    const entries = await home.queueAdd([
      t.songs[0],
      t.songs[1],
      t.songs[0],
      t.songs[1],
    ]);
    const path = '/api/v1/players/1';
    const queue = home.queueView();
    const events: string[][] = [];
    const off = t.f.notify!.subscribe((types) => events.push([...types]));
    const plays = async (index: number) => {
      events.length = 0;
      const response = await t.f.json(`${path}/play`, 'POST', {
        entryId: String(entries[index].id),
      }, credential);
      assertEquals(response.status, 204, await response.text());
      assertEquals(events, [['player', 'nowPlaying']]);
      const { player } = await t.read(path, credential);
      assertEquals([player.state, player.current.entryId, player.positionMs], [
        'playing',
        String(entries[index].id),
        0,
      ]);
      assertEquals(home.queueView(), queue);
      const last = home.lastCommand()!;
      assertEquals([last.kind, last.detail, last.source.user], [
        'play',
        `entryId=${entries[index].id}`,
        'member',
      ]);
      await home.seek({ positionMs: 100 });
    };
    await plays(2); // stopped, never started
    await plays(0); // playing
    await plays(0); // the current entry
    await t.command(`${path}/pause`, 'POST', credential, {});
    await plays(3);
    await t.command(`${path}/stop`, 'POST', credential, {});
    await plays(1);
    off();
    assertEquals(t.players.get(kitchen.id).queueView(), other);

    await t.persistence.drain();
    const saved = await t.f.store.playback.loadPlayerState(1);
    assertEquals([saved?.state, saved?.currentIndex], ['play', 1]);

    // Without an entry, play still resumes where the player was.
    await t.command(`${path}/pause`, 'POST', credential, {});
    await t.command(`${path}/play`, 'POST', credential, {});
    const { player } = await t.read(path, credential);
    assertEquals([player.state, player.current.entryId, player.positionMs], [
      'playing',
      String(entries[1].id),
      100,
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('play HTTP refuses unknown entries, fields and starts without changing anything', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const kitchen = await t.players.create('Kitchen');
    const [foreign] = await t.players.get(kitchen.id).queueAdd(t.songs);
    await t.addSpeaker('entry');
    await t.players.join(1, 'entry');
    const home = t.players.get(1);
    const [first, second] = await home.queueAdd(t.songs, { play: true });
    const before = [home.playerView(), home.queueView(), home.lastCommand()];
    const refused = async (body: unknown, status: number, code: string) => {
      await error(
        await t.f.json('/api/v1/players/1/play', 'POST', body, credential),
        status,
        code,
      );
      assertEquals(
        [home.playerView(), home.queueView(), home.lastCommand()],
        before,
      );
    };
    for (const entryId of ['', '0', '01', '-1', 'bad', '9007199254740992']) {
      await refused({ entryId }, 404, 'not_found');
    }
    for (const entryId of [null, first.id, [String(first.id)], {}]) {
      await refused({ entryId }, 400, 'invalid_field');
    }
    await refused({ entryId: String(foreign.id) }, 404, 'missing_entry');
    await refused({ entryId: '999999' }, 404, 'missing_entry');
    await refused(
      { entryId: String(second.id), expectedVersion: 1 },
      400,
      'unknown_field',
    );
    await error(
      await t.f.json('/api/v1/players/999/play', 'POST', {
        entryId: String(second.id),
      }, credential),
      404,
      'not_found',
    );

    // No speaker: the start is refused and the bookmark stays.
    await t.players.leave(1, 'entry');
    const paused = [home.playerView(), home.queueView(), home.lastCommand()];
    await error(
      await t.f.json('/api/v1/players/1/play', 'POST', {
        entryId: String(second.id),
      }, credential),
      409,
      'no_target',
    );
    assertEquals(
      [home.playerView(), home.queueView(), home.lastCommand()],
      paused,
    );
    assertEquals(home.playerView().current?.id, first.id);
  } finally {
    await t.close();
  }
});

Deno.test('play HTTP follows its entry through edits another client makes before and during the start', async () => {
  let hold: PromiseWithResolvers<void> | undefined;
  let entered = Promise.withResolvers<void>();
  const t = await setup(async () => {
    entered.resolve();
    await hold?.promise;
  });
  try {
    const { credential: one } = await t.f.login('bearer');
    const { credential: two } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    await t.addSpeaker('entry');
    await t.players.join(1, 'entry');
    const home = t.players.get(1);
    const [a, b, c, d, e] = await home.queueAdd([
      t.songs[0],
      t.songs[1],
      t.songs[0],
      t.songs[1],
      t.songs[0],
    ], { play: true });
    const path = '/api/v1/players/1';
    const play = (id: number) =>
      t.f.json(`${path}/play`, 'POST', { entryId: String(id) }, one);
    const move = (id: number, position: number) =>
      t.command(`${path}/queue/items/${id}`, 'PATCH', two, { position }, 200);
    const remove = (id: number) =>
      t.command(`${path}/queue/items/${id}`, 'DELETE', two);
    const order = () => home.queueView().items.map(({ id }) => id);
    const during = async (id: number, edit: () => Promise<unknown>) => {
      hold = Promise.withResolvers<void>();
      entered = Promise.withResolvers<void>();
      const response = play(id);
      await entered.promise;
      const before = home.playerView();
      await edit();
      assertEquals(home.playerView(), before, 'the current song plays on');
      hold.resolve();
      hold = undefined;
      return { response: await response, before };
    };

    await move(d.id, 0);
    const moved = await play(d.id);
    assertEquals(moved.status, 204, await moved.text());
    assertEquals(home.playerView().current?.id, d.id);
    assertEquals(order(), [d.id, a.id, b.id, c.id, e.id]);

    await remove(c.id);
    const before = [home.playerView(), home.queueView(), home.lastCommand()];
    await error(await play(c.id), 404, 'missing_entry');
    assertEquals(
      [home.playerView(), home.queueView(), home.lastCommand()],
      before,
    );

    // The same two edits while the speakers get ready.
    const target = await during(e.id, () => move(e.id, 1));
    assertEquals(target.response.status, 204, await target.response.text());
    assertEquals(home.playerView().current?.id, e.id);
    assertEquals(order(), [d.id, e.id, a.id, b.id]);

    const unrelated = await during(b.id, () => remove(d.id));
    assertEquals(unrelated.response.status, 204);
    await unrelated.response.body?.cancel();
    assertEquals(home.playerView().current?.id, b.id);

    const removed = await during(a.id, () => remove(a.id));
    await error(removed.response, 404, 'missing_entry');
    assertEquals(home.playerView(), removed.before);
    assertEquals(order(), [e.id, b.id]);

    // A station that is gone is skipped, but only while its entry is there.
    const station = await t.f.store.radio.create({
      name: 'Gone station',
      streamUrl: 'http://melofon.home:1234/gone',
      homePageUrl: null,
    });
    const added = await t.command(`${path}/queue/items`, 'POST', two, {
      references: [
        { kind: 'station', id: station.id },
        { kind: 'song', id: t.songs[0].id },
      ],
    }, 201);
    const gone = Number(added.items[0].entryId);
    await t.f.store.radio.delete(station.id);
    const skipped = await during(gone, () => remove(gone));
    await error(skipped.response, 404, 'missing_entry');
    assertEquals(home.playerView(), skipped.before);
  } finally {
    hold?.resolve();
    await t.close();
  }
});

Deno.test('queue clear HTTP after=current removes exactly the listed upcoming entries while the song plays on', async () => {
  for (const method of ['off', 'melofon', 'preshuffle', 'random'] as const) {
    const t = await setup();
    try {
      const { credential } = await t.f.login('bearer');
      await t.addSpeaker('clear');
      await t.players.join(1, 'clear');
      const home = t.players.get(1);
      if (method !== 'off') {
        await t.f.state.set('playback.shuffleMethod', method);
      }
      await home.queueAdd([
        t.songs[0],
        t.songs[1],
        t.songs[0],
        t.songs[1],
        t.songs[0],
      ], { play: true });
      if (method !== 'off') await home.setShuffle(true);
      const path = '/api/v1/players/1/queue';
      const all = (await t.read(`${path}?view=all`, credential)).items;
      await home.playEntry(Number(all[2].entryId));
      await home.seek({ positionMs: 100 });
      const lease = home.openSource(
        Number(all[2].entryId),
        home.playerView().generation,
      )!;
      const prepared = await home.prepareNextSource(lease);
      assert(prepared.status === 'read');
      const listed = await t.read(path, credential);
      assertEquals(listed.items.length, 3);
      for (const state of ['play', 'pause', 'stop'] as const) {
        if (state !== 'play') await home[state]();
        const before = home.playerView();
        const { version } = home.queueView();
        const events: string[][] = [];
        const off = t.f.notify!.subscribe((types) => events.push([...types]));
        await t.command(`${path}?after=current`, 'DELETE', credential);
        off();
        // Now-playing only follows who gave the last command.
        assertEquals(
          events.flat().filter((type) => type !== 'nowPlaying'),
          ['queue'],
        );
        assertEquals(home.playerView(), before);
        if (state === 'play') {
          assert(!lease.signal.aborted, 'the playing source goes on');
          // Random may have drawn one of the entries which stay.
          const { source } = prepared.read;
          const stays = home.queueView().items.some(({ id }) =>
            id === source.entryId
          );
          if (method !== 'random') assert(!stays);
          assertEquals(source.signal.aborted, !stays);
          assertEquals(home.queueView().version, version + 1);
        }
        const upcoming = await t.read(path, credential);
        assertEquals(upcoming.items, listed.items.slice(0, 1));
        const rest = await t.read(`${path}?view=all`, credential);
        assertEquals(rest.items, all.slice(0, 3), method);
        assertEquals([home.lastCommand()?.kind, home.lastCommand()?.intent], [
          'queueClear',
          'none',
        ]);
        await t.persistence.drain();
        const saved = await t.f.store.playback.loadQueue(1);
        assertEquals(
          saved.items.map(({ id }) => String(id)),
          all.slice(0, 3).map((item: { entryId: string }) => item.entryId),
        );
        await home.queueAdd(t.songs);
      }
    } finally {
      await t.close();
    }
  }
});

Deno.test('queue clear HTTP after=current without a current song ends like a normal clear', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    const path = '/api/v1/players/1';
    const cleared = async (query: string) => {
      await home.queueAdd(t.songs);
      await t.command(`${path}/queue${query}`, 'DELETE', credential);
      const { player } = await t.read(path, credential);
      const { positionAtMs: _at, queueVersion: _version, ...state } = player;
      return { state, queue: home.queueView().items };
    };
    const normal = await cleared('');
    assertEquals(normal.queue, []);
    assertEquals(normal.state.state, 'stopped');
    assertEquals(await cleared('?after=current'), normal);
  } finally {
    await t.close();
  }
});

Deno.test('queue clear HTTP after=current checks its value and the version before anything changes', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    await t.addSpeaker('clear');
    await t.players.join(1, 'clear');
    const home = t.players.get(1);
    await home.queueAdd(t.songs, { play: true });
    const path = '/api/v1/players/1/queue';
    const stale = home.queueView().version;
    const [, , added] = [
      ...home.queueView().items,
      ...await home.queueAdd(t.songs),
    ];
    const before = [home.playerView(), home.queueView(), home.lastCommand()];
    const refused = async (query: string, status: number, code: string) => {
      const response = await t.f.json(
        `${path}?${query}`,
        'DELETE',
        undefined,
        credential,
      );
      const body = await response.json();
      assertEquals([response.status, body.code], [status, code]);
      assertEquals(
        [home.playerView(), home.queueView(), home.lastCommand()],
        before,
      );
      return body;
    };
    for (
      const query of [
        'after=',
        'after=next',
        `after=${added.id}`,
        'after=current&after=current',
        'after=current&expectedVersion=x',
      ]
    ) await refused(query, 400, 'invalid_field');
    await refused('after=current&extra=1', 400, 'unknown_field');
    const conflict = await refused(
      `after=current&expectedVersion=${stale}`,
      409,
      'queue_conflict',
    );
    const { version } = home.queueView();
    assertEquals(conflict.details, { version });
    // One entry's own route knows no "after".
    const item = await t.f.json(
      `${path}/items/${added.id}?after=current`,
      'DELETE',
      undefined,
      credential,
    );
    await error(item, 400, 'unknown_field');
    await t.command(
      `${path}?after=current&expectedVersion=${version}`,
      'DELETE',
      credential,
    );
    assertEquals(home.queueView().items.length, 1);
    assertEquals(home.playerView().state, 'play');
  } finally {
    await t.close();
  }
});

Deno.test('queue clear HTTP after=current meets a waiting jump: a kept entry plays, a cleared one is missing', async () => {
  let hold: PromiseWithResolvers<void> | undefined;
  let entered = Promise.withResolvers<void>();
  const t = await setup(async () => {
    entered.resolve();
    await hold?.promise;
  });
  try {
    const { credential: one } = await t.f.login('bearer');
    const { credential: two } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    await t.addSpeaker('clear');
    await t.players.join(1, 'clear');
    const home = t.players.get(1);
    const path = '/api/v1/players/1';
    for (const target of [0, 2]) {
      await home.queueAdd([t.songs[0], t.songs[1], t.songs[0]], {
        play: true,
        clear: true,
      });
      const entries = home.queueView().items;
      await home.next();
      const before = home.playerView();
      hold = Promise.withResolvers<void>();
      entered = Promise.withResolvers<void>();
      const jump = t.f.json(`${path}/play`, 'POST', {
        entryId: String(entries[target].id),
      }, one);
      await entered.promise;
      await t.command(`${path}/queue?after=current`, 'DELETE', two);
      assertEquals(home.playerView(), before);
      hold.resolve();
      hold = undefined;
      const response = await jump;
      assertEquals(home.queueView().items, entries.slice(0, 2));
      if (target === 0) {
        assertEquals(response.status, 204, await response.text());
        assertEquals(home.playerView().current?.id, entries[0].id);
      } else {
        await error(response, 404, 'missing_entry');
        assertEquals(home.playerView(), before);
      }
    }
  } finally {
    hold?.resolve();
    await t.close();
  }
});

Deno.test('queue move HTTP rejects an observed-current mismatch at the same version', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    await t.addSpeaker('edit-target');
    await t.players.join(1, 'edit-target');
    const [a, b, c] = await home.queueAdd(
      [t.songs[0], t.songs[0], t.songs[1]],
      { play: true },
    );
    const path = '/api/v1/players/1/queue';
    const observed = await t.read(`${path}?view=upNext`, credential);
    assertEquals(observed.currentEntryId, String(a.id));
    await home.next();
    assertEquals(home.playerView().current?.id, b.id);
    const before = home.queueView();
    assertEquals(before.version, observed.version);
    const last = home.lastCommand();
    const move = (extra: object, id = c.id) =>
      t.f.json(`${path}/items/${id}`, 'PATCH', {
        position: 1,
        expectedVersion: observed.version,
        ...extra,
      }, credential);
    for (const expectedCurrentEntryId of [observed.currentEntryId, null]) {
      const conflict = await move({ expectedCurrentEntryId });
      assertEquals(conflict.status, 409, await conflict.clone().text());
      const { code, details } = await conflict.json();
      assertEquals(code, 'queue_conflict');
      assertEquals(details, {
        version: before.version,
        currentEntryId: String(b.id),
      });
      assertEquals(home.queueView(), before);
      assertEquals(home.lastCommand(), last);
    }
    // Legacy clients can still edit absolute positions with only the version.
    const legacy = await move({});
    assertEquals(legacy.status, 200, await legacy.text());
    assertEquals(home.queueView().items.map(({ id }) => id), [
      a.id,
      c.id,
      b.id,
    ]);

    home.queueClear();
    const [head, tail] = await home.queueAdd(t.songs);
    const stopped = home.queueView();
    const conflict = await move({
      expectedVersion: stopped.version,
      expectedCurrentEntryId: String(b.id),
    }, tail.id);
    assertEquals(conflict.status, 409, await conflict.clone().text());
    assertEquals((await conflict.json()).details, {
      version: stopped.version,
      currentEntryId: null,
    });
    assertEquals(home.queueView(), stopped);
    const accepted = await move({
      expectedVersion: stopped.version,
      expectedCurrentEntryId: null,
      position: 0,
    }, tail.id);
    assertEquals(accepted.status, 200, await accepted.text());
    assertEquals(home.queueView().items.map(({ id }) => id), [
      tail.id,
      head.id,
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('queue removal HTTP spares an entry which has become current at the same version', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    await t.addSpeaker('edit-target');
    await t.players.join(1, 'edit-target');
    const [a, b, c, d] = await home.queueAdd(
      [t.songs[0], t.songs[1], t.songs[0], t.songs[1]],
      { play: true },
    );
    const path = '/api/v1/players/1/queue';
    const ids = () => home.queueView().items.map(({ id }) => id);
    const remove = (id: number, query: string) =>
      t.f.json(`${path}/items/${id}?${query}`, 'DELETE', undefined, credential);
    const observed = await t.read(`${path}?view=upNext`, credential);
    assertEquals(observed.currentEntryId, String(a.id));
    await home.next();
    const before = home.queueView();
    const playing = home.playerView();
    const last = home.lastCommand();
    assertEquals(before.version, observed.version);
    assertEquals([playing.state, playing.current?.id], ['play', b.id]);
    const version = `expectedVersion=${observed.version}`;
    const current = (id: unknown) => `expectedCurrentEntryId=${id}`;
    const refused = async (id: number, query: string, details: object) => {
      const response = await remove(id, query);
      assertEquals(response.status, 409, await response.clone().text());
      const body = await response.json();
      assertEquals([body.code, body.details], ['queue_conflict', details]);
      assertEquals(home.queueView(), before);
      assertEquals(home.playerView(), playing);
      assertEquals(home.lastCommand(), last);
      return body.message;
    };
    const now = { version: before.version, currentEntryId: String(b.id) };
    for (const seen of [a.id, null]) {
      for (const query of [current(seen), `${version}&${current(seen)}`]) {
        for (const id of [b.id, d.id]) {
          assertEquals(
            await refused(id, query, now),
            'Current queue entry has changed',
          );
        }
      }
    }
    // Either one is enough to refuse it.
    const stale = `expectedVersion=${before.version - 1}`;
    await refused(d.id, `${stale}&${current(b.id)}`, now);
    await refused(d.id, stale, { version: before.version });

    // Another entry goes, and the current one plays on.
    const other = await remove(d.id, `${version}&${current(b.id)}`);
    assertEquals(other.status, 204, await other.text());
    assertEquals(ids(), [a.id, b.id, c.id]);
    assertEquals(home.playerView().current?.id, b.id);
    assertEquals(home.playerView().state, 'play');
    // Who knows that it plays can remove it.
    const wanted = await remove(b.id, current(b.id));
    assertEquals(wanted.status, 204, await wanted.text());
    assertEquals(ids(), [a.id, c.id]);
    assertEquals(home.playerView().current?.id, c.id);
    // Without the new precondition everything is as before.
    const legacy = await remove(
      c.id,
      `expectedVersion=${home.queueView().version}`,
    );
    assertEquals(legacy.status, 204, await legacy.text());
    assertEquals(ids(), [a.id]);
  } finally {
    await t.close();
  }
});

Deno.test('queue removal HTTP takes null for a queue without a current entry', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    const [head, tail] = await home.queueAdd(t.songs);
    const stopped = home.queueView();
    assertEquals(home.playerView().current, null);
    const remove = (query: string) =>
      t.f.json(
        `/api/v1/players/1/queue/items/${tail.id}?expectedCurrentEntryId=${query}`,
        'DELETE',
        undefined,
        credential,
      );
    const conflict = await remove(String(head.id));
    assertEquals(conflict.status, 409, await conflict.clone().text());
    assertEquals((await conflict.json()).details, {
      version: stopped.version,
      currentEntryId: null,
    });
    assertEquals(home.queueView(), stopped);
    const removed = await remove('null');
    assertEquals(removed.status, 204, await removed.text());
    assertEquals(home.queueView().items.map(({ id }) => id), [head.id]);
  } finally {
    await t.close();
  }
});

Deno.test('queue edit HTTP refuses stale versions before mutation or provenance and reports the current version', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const home = t.players.get(1);
    const [entry] = await home.queueAdd(t.songs);
    const stale = home.queueView().version;
    await home.queueAdd(t.songs);
    const before = home.queueView();
    const last = home.lastCommand();
    const path = '/api/v1/players/1/queue';
    for (
      const [url, method, body] of [
        [`${path}/items/${entry.id}`, 'PATCH', {
          position: 1,
          expectedVersion: stale,
        }],
        [
          `${path}/items/${entry.id}?expectedVersion=${stale}`,
          'DELETE',
          undefined,
        ],
        [`${path}?expectedVersion=${stale}`, 'DELETE', undefined],
      ] as const
    ) {
      const response = await t.f.json(url, method, body, credential);
      assertEquals(response.status, 409);
      assertEquals(await response.json(), {
        code: 'queue_conflict',
        message: 'Queue version has changed',
        details: { version: before.version },
      });
      assertEquals(home.queueView(), before);
      assertEquals(home.lastCommand(), last);
    }
    await t.command(`${path}/items/${entry.id}`, 'PATCH', credential, {
      position: 1,
      expectedVersion: before.version,
    }, 200);
    await t.command(
      `${path}?expectedVersion=${home.queueView().version}`,
      'DELETE',
      credential,
    );
    assertEquals(home.playerView().state, 'stop');
    assert(home.queueView().version > before.version);
  } finally {
    await t.close();
  }
});

Deno.test('queue edit HTTP validates ids, positions, versions, Origin and authentication without changing either player', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const home = t.players.get(1);
    const [entry] = await home.queueAdd(t.songs);
    const other = await t.players.create('Kitchen');
    const [foreign] = await t.players.get(other.id).queueAdd(t.songs);
    const before = home.queueView();
    const path = '/api/v1/players/1/queue';
    for (
      const body of [
        {},
        { position: -1 },
        { position: 1.5 },
        { position: '1' },
        { position: 0, expectedVersion: -1 },
        { position: 0, expectedVersion: null },
        { position: 0, expectedVersion: '1' },
        { where: 'end' },
        { where: 'next', position: 0 },
        { where: 'next', expectedCurrentEntryId: null },
        { position: 0, expectedCurrentEntryId: 1 },
        { position: 0, expectedCurrentEntryId: 'not-an-entry-id' },
        { position: 0, extra: true },
      ]
    ) {
      const response = await t.f.json(
        `${path}/items/${entry.id}`,
        'PATCH',
        body,
        credential,
      );
      assertEquals(response.status, 400, await response.clone().text());
      await response.body?.cancel();
    }
    for (
      const query of [
        'expectedVersion=-1',
        'expectedVersion=1.2',
        'expectedVersion=x',
        'expectedVersion=9007199254740992',
        'expectedVersion=1&expectedVersion=2',
        'expectedCurrentEntryId=',
        'expectedCurrentEntryId=0',
        'expectedCurrentEntryId=01',
        'expectedCurrentEntryId=not-an-entry-id',
        'expectedCurrentEntryId=null&expectedCurrentEntryId=null',
        'extra=1',
      ]
    ) {
      for (const url of [path, `${path}/items/${entry.id}`]) {
        const response = await t.f.json(
          `${url}?${query}`,
          'DELETE',
          undefined,
          credential,
        );
        assertEquals(response.status, 400, await response.clone().text());
        await response.body?.cancel();
      }
    }
    for (
      const id of [
        '0',
        '01',
        '-1',
        'bad',
        '9007199254740992',
        String(foreign.id),
      ]
    ) {
      for (const method of ['DELETE', 'PATCH']) {
        const response = await t.f.json(
          `${path}/items/${id}`,
          method,
          method === 'PATCH' ? { position: 0 } : undefined,
          credential,
        );
        assertEquals(response.status, 404, await response.clone().text());
        await response.body?.cancel();
      }
    }
    for (const url of [path, `${path}/items/${entry.id}`]) {
      await error(
        await t.f.json(url, 'DELETE', undefined),
        401,
        'unauthenticated',
      );
      await error(
        await t.f.json(
          url,
          'DELETE',
          undefined,
          credential,
          'http://other.home',
        ),
        403,
        'origin',
      );
    }
    assertEquals(home.queueView(), before);
    const missing = await t.f.json(
      '/api/v1/players/999/queue',
      'DELETE',
      undefined,
      credential,
    );
    assertEquals(missing.status, 404);
    await missing.body?.cancel();
    const rebased = await t.f.json(
      `/_melofon/api/v1/players/1/queue/items/${entry.id}`,
      'PATCH',
      { position: 1 },
      credential,
    );
    assertEquals(rebased.status, 200);
    assertEquals((await rebased.json()).entry.entryId, String(entry.id));
  } finally {
    await t.close();
  }
});

Deno.test('queue edit HTTP rechecks the expected version after slow successor preparation', async () => {
  let hold = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const t = await setup(async () => {
    if (!hold) return;
    entered.resolve();
    await release.promise;
  });
  try {
    const { credential } = await t.f.login('bearer');
    await t.addSpeaker('slow-remove');
    await t.players.join(1, 'slow-remove');
    const home = t.players.get(1);
    const resolver = createQueueResolver({
      getSong: () => Promise.resolve(null),
      getStation: () => Promise.resolve(null),
    });
    const media =
      (await resolver({ kind: 'url', url: 'http://radio.home/live' }))!;
    assert(media.facts.kind === 'web');
    media.facts.mode = 'live';
    const entries = await home.queueAddSources([media, media], { play: true });
    const lease = home.openSource(entries[0].id, home.playerView().generation)!;
    const expected = home.queueView().version;
    const last = home.lastCommand();
    hold = true;
    const pending = t.f.json(
      `/api/v1/players/1/queue/items/${
        entries[0].id
      }?expectedVersion=${expected}`,
      'DELETE',
      undefined,
      credential,
    );
    await entered.promise;
    assert(home.reportSourceMetadata(lease, { streamTitle: 'New broadcast' }));
    const before = home.queueView();
    release.resolve();
    const response = await pending;
    assertEquals(response.status, 409);
    const conflict = await response.json();
    assertEquals([conflict.code, conflict.details.version], [
      'queue_conflict',
      before.version,
    ]);
    assertEquals(home.queueView(), before);
    assertEquals(home.lastCommand(), last);
    assertEquals(home.playerView().current!.id, entries[0].id);
    assert(!lease.signal.aborted);
  } finally {
    release.resolve();
    await t.close();
  }
});

Deno.test('queue add HTTP expands every reference in order, preserving duplicates and leaf identities', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'cookie',
      'member',
      'password-member',
    );
    const library = createLibrary(t.f.store);
    const playlists = createPlaylists(t.f.store);
    const album = (await library.getAlbum(t.songs[0].albumId!))!;
    const artistId = (await library.listArtists())[0].id;
    const artistAlbums = await library.albumsByArtist(artistId);
    const artistSongs = (await Promise.all(artistAlbums.map((a) =>
      library.getAlbum(a.id)
    )))
      .flatMap((a) => a!.songs.map((s) => s.id));
    const own = await playlists.create('member', 'My queue', [
      t.songs[1].id,
      t.songs[0].id,
      t.songs[1].id,
    ]);
    const station = await t.f.store.radio.create({
      name: 'Local station',
      streamUrl: 'http://melofon.home/radio',
      homePageUrl: null,
    });
    const root = (await createLibraries(t.f.store).list())[0];
    const folder = {
      kind: 'folder',
      libraryId: root.id,
      path: 'Fixture Artist/Fixture Album',
    };
    const folderSongs = (await createFolders(t.f.store).browse({
      ...folder,
      folders: { offset: 0, limit: 10 },
      songs: { offset: 0, limit: 10 },
    })).songs.rows;
    const cases = [
      { reference: { kind: 'song', id: t.songs[0].id }, ids: [t.songs[0].id] },
      {
        reference: { kind: 'album', id: album.album.id },
        ids: album.songs.map((s) => s.id),
      },
      { reference: { kind: 'artist', id: artistId }, ids: artistSongs },
      { reference: folder, ids: folderSongs.map((s) => s.id) },
      { reference: { kind: 'playlist', id: own.id }, ids: own.trackIds },
    ];
    for (const { reference, ids } of cases) {
      const result = await t.command(
        '/api/v1/players/1/queue/items',
        'POST',
        credential,
        { references: [reference], clear: true },
        201,
      );
      assertEquals(result.count, ids.length);
      assertEquals(
        result.items.map((e: { reference: unknown }) => e.reference),
        ids.map((id) => ({ kind: 'song', id })),
      );
      const page = await t.read('/api/v1/players/1/queue?view=all', credential);
      assertEquals(page.items, result.items);
      assertEquals(page.version, result.version);
    }
    const url = 'http://melofon.home/announcement';
    const result = await t.command(
      '/api/v1/players/1/queue/items',
      'POST',
      credential,
      {
        clear: true,
        references: [
          { kind: 'song', id: t.songs[0].id },
          { kind: 'station', id: station.id },
          { kind: 'url', url },
          { kind: 'song', id: t.songs[0].id },
        ],
      },
      201,
    );
    assertEquals(result.count, 4);
    assertEquals(
      result.items.map((e: { reference: { kind: string } }) =>
        e.reference.kind
      ),
      ['song', 'station', 'url', 'song'],
    );
    assertEquals(
      new Set(result.items.map((e: { entryId: string }) => e.entryId)).size,
      4,
    );
    assertEquals(result.items[1].media.title, 'Local station');
    assertEquals(result.items[2].reference, { kind: 'url', url });
    const home = t.players.get(1);
    assertEquals(home.lastCommand()?.source.user, 'member');
    assertEquals(home.lastCommand()?.source.via, 'melofon');
    await t.persistence.drain();
    assertEquals(
      (await t.f.store.playback.loadQueue(1)).items.map((e) => e.reference),
      result.items.map((e: { reference: unknown }) => e.reference),
    );
  } finally {
    await t.close();
  }
});

Deno.test('player PATCH accepts boolean shuffle with command provenance and rejects other values', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login();
    const path = '/api/v1/players/1';
    const home = t.players.get(1);
    await home.queueAdd(t.songs);
    for (const shuffle of [true, false]) {
      const { player } = await t.command(
        path,
        'PATCH',
        credential,
        { isShuffleEnabled: shuffle },
        200,
      );
      assertEquals(player.isShuffleEnabled, shuffle);
      assertEquals(home.lastCommand()?.kind, 'shuffle');
      assertEquals(home.lastCommand()?.source.kind, 'http');
      assertEquals(home.lastCommand()?.source.via, 'melofon');
    }
    for (const shuffle of ['true', 1, null]) {
      await error(
        await t.f.json(
          path,
          'PATCH',
          { isShuffleEnabled: shuffle },
          credential,
        ),
        400,
        'invalid_field',
      );
      assertEquals(home.playerView().shuffle, false);
    }
  } finally {
    await t.close();
  }
});

Deno.test('a regular user reads the effective method even with shuffle off', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const path = '/api/v1/players/1';
    const initial = (await t.read(path, credential)).player;
    assertEquals([initial.isShuffleEnabled, initial.shuffleMethod], [
      false,
      'melofon',
    ]);
    const admin = await t.f.login('bearer');
    await t.command('/api/v1/admin/settings', 'PATCH', admin.credential, {
      changes: [{
        key: 'playback.shuffleMethod',
        revision: 0,
        value: 'random',
      }],
    }, 200);
    const updated = (await t.read(path, credential)).player;
    assertEquals([updated.isShuffleEnabled, updated.shuffleMethod], [
      false,
      'random',
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('reading a player deleted during the shuffle setting read returns not_found', async () => {
  const row = { id: 2, name: 'Study', isDefault: false };
  const rows: PlayerRow[] = [row];
  const shuffle = Promise.withResolvers<'melofon'>();
  const player = createPlayer();
  const context = {
    app: {
      players: {
        get: () => ({
          shuffleMethod: () => shuffle.promise,
          playerView: () => player.status(),
          playerSnapshot: () => Promise.resolve(player.status()),
          serverNowPlayingView: () => null,
          queueView: () => ({ version: 0 }),
        }),
        list: () => rows,
        members: () => [],
      },
      publicAddress: { prefix: () => Promise.resolve('/api/v1') },
    },
  } as unknown as HatContext;
  const payload = playerPayload(context, row.id);
  rows.pop();
  shuffle.resolve('melofon');

  const failure = await assertRejects(() => payload, HttpError);
  assertEquals(failure.status, 404);
  assertEquals(failure.body, {
    code: 'not_found',
    message: 'Player not found',
  });
});

Deno.test('reading a player deleted during native position adoption returns not_found', async () => {
  const row = { id: 2, name: 'Study', isDefault: false };
  const rows: PlayerRow[] = [row];
  const player = createPlayer();
  const entered = Promise.withResolvers<void>();
  const snapshot = Promise.withResolvers<ReturnType<typeof player.status>>();
  const context = {
    app: {
      players: {
        get: () => ({
          shuffleMethod: () => Promise.resolve('melofon'),
          playerSnapshot: () => {
            entered.resolve();
            return snapshot.promise;
          },
        }),
        list: () => rows,
      },
    },
  } as unknown as HatContext;
  const payload = playerPayload(context, row.id);
  await entered.promise;
  rows.pop();
  snapshot.resolve(player.status());
  const failure = await assertRejects(() => payload, HttpError);
  assertEquals(failure.status, 404);
  assertEquals(failure.body, {
    code: 'not_found',
    message: 'Player not found',
  });
});

Deno.test('unknown episode reference fails without changing the queue', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const path = '/api/v1/players/1/queue';
    const before = await t.read(path, credential);
    const response = await t.f.json(`${path}/items`, 'POST', {
      references: [
        { kind: 'song', id: t.songs[0].id },
        { kind: 'episode', id: 'future-episode' },
      ],
    }, credential);
    assertEquals(response.status, 404);
    assertEquals(await response.json(), {
      code: 'missing_reference',
      message: 'Media not found',
    });
    assertEquals(await t.read(path, credential), before);
  } finally {
    await t.close();
  }
});

Deno.test('queue add HTTP resolves end, next and positions on the server and starts the first added song', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const path = '/api/v1/players/1';
    const home = t.players.get(1);
    const other = await t.players.create('Kitchen');
    await t.players.get(other.id).queueAdd([t.songs[1]]);
    const otherBefore = t.players.get(other.id).queueView();
    await t.addSpeaker('add-target');
    await t.players.join(1, 'add-target');
    const add = (body: unknown) =>
      t.command(`${path}/queue/items`, 'POST', credential, body, 201);
    const refs = (index: number) => [{ kind: 'song', id: t.songs[index].id }];
    await add({ references: [...refs(0), ...refs(1)], startPlaying: true });
    const original = home.playerView().current!.id;
    const next = await add({ references: refs(1), where: 'next' });
    assertEquals(next.items[0].position, 1);
    assertEquals(home.playerView().current!.id, original);
    assertEquals(home.playerView().state, 'play');
    const inserted = await add({ references: refs(0), where: { position: 0 } });
    assertEquals(inserted.items[0].position, 0);
    assertEquals(home.playerView().current!.id, original);
    const end = await add({
      references: refs(1),
      where: { position: 999 },
      startPlaying: true,
    });
    assertEquals(end.items[0].position, 4);
    assertEquals(String(home.playerView().current!.id), end.items[0].entryId);
    await t.command(`${path}/pause`, 'POST', credential, {});
    const append = await add({ references: refs(0), where: 'end' });
    assertEquals(append.items[0].position, 5);
    assertEquals(home.playerView().state, 'pause');
    assertEquals(String(home.playerView().current!.id), end.items[0].entryId);
    const fresh = await add({
      references: [...refs(1), ...refs(0)],
      where: 'next',
      clear: true,
      startPlaying: true,
    });
    assertEquals(fresh.items.map((e: { position: number }) => e.position), [
      0,
      1,
    ]);
    assertEquals(String(home.playerView().current!.id), fresh.items[0].entryId);
    assertEquals(home.playerView().state, 'play');
    assertEquals(t.players.get(other.id).queueView(), otherBefore);
    await t.command(`${path}/stop`, 'POST', credential, {});
    home.queueClear();
    const noCurrent = await add({ references: refs(0), where: 'next' });
    assertEquals(noCurrent.items[0].position, 0);
    assertEquals(home.playerView().state, 'stop');
  } finally {
    await t.close();
  }
});

Deno.test('queue add HTTP inserts after the named occurrence and honors the queue version', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const path = '/api/v1/players/1/queue/items';
    const first = { kind: 'song', id: t.songs[0].id };
    const second = { kind: 'song', id: t.songs[1].id };
    const initial = await t.command(path, 'POST', credential, {
      references: [first, first, first],
    }, 201);
    const [head, anchor, tail] = initial.items;
    const body = {
      references: [second, first],
      where: { afterEntry: anchor.entryId },
      expectedVersion: initial.version,
    };
    const added = await t.command(path, 'POST', credential, body, 201);
    assertEquals(
      added.items.map((entry: { position: number }) => entry.position),
      [2, 3],
    );
    const home = t.players.get(1);
    const queue = home.queueView();
    assertEquals(queue.items.map(({ id }) => String(id)), [
      head.entryId,
      anchor.entryId,
      added.items[0].entryId,
      added.items[1].entryId,
      tail.entryId,
    ]);
    assertEquals(added.version, queue.version);
    const stale = await t.command(path, 'POST', credential, body, 409);
    assertEquals(stale.code, 'queue_conflict');
    assertEquals(stale.details, { version: queue.version });
    for (
      const [afterEntry, clear] of [['99999', false], ['unknown', false], [
        anchor.entryId,
        true,
      ]]
    ) {
      const missing = await t.command(path, 'POST', credential, {
        ...body,
        where: { afterEntry },
        expectedVersion: queue.version,
        clear,
      }, 404);
      assertEquals(missing.code, 'not_found');
      assertEquals(missing.details, {
        field: 'where.afterEntry',
        entryId: afterEntry,
      });
      assertEquals(home.queueView(), queue);
    }
  } finally {
    await t.close();
  }
});

Deno.test('queue add HTTP uses caller playlist visibility and refuses entire unresolved batches before clear or play', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const playlists = createPlaylists(t.f.store);
    const privateList = await playlists.create('admin', 'Private', [
      t.songs[1].id,
    ]);
    const publicList = await playlists.create('admin', 'Public', [
      t.songs[1].id,
    ], true);
    const home = t.players.get(1);
    await home.queueAdd(t.songs);
    const before = home.queueView();
    const last = home.lastCommand();
    const failReferences = [
      { kind: 'playlist', id: privateList.id },
      ...['song', 'album', 'artist', 'playlist', 'station'].map((kind) => ({
        kind,
        id: 'missing',
      })),
      {
        kind: 'folder',
        libraryId: (await createLibraries(t.f.store).list())[0].id,
        path: 'missing',
      },
    ];
    for (const reference of failReferences) {
      const response = await t.f.json('/api/v1/players/1/queue/items', 'POST', {
        references: [{ kind: 'song', id: t.songs[0].id }, reference],
        clear: true,
        startPlaying: true,
      }, credential);
      assertEquals(response.status, 404, await response.clone().text());
      await response.body?.cancel();
      assertEquals(home.queueView(), before);
      assertEquals(home.lastCommand(), last);
    }
    const result = await t.command(
      '/api/v1/players/1/queue/items',
      'POST',
      credential,
      {
        references: [{ kind: 'playlist', id: publicList.id }],
        clear: true,
      },
      201,
    );
    assertEquals(result.items[0].reference.id, t.songs[1].id);
  } finally {
    await t.close();
  }
});

Deno.test('queue add HTTP recursively expands canonical folders without filesystem path access', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('cookie');
    const root = (await createLibraries(t.f.store).list())[0];
    const all = await createLibrary(t.f.store).listSongs({
      offset: 0,
      size: 100,
    });
    const result = await t.command(
      '/api/v1/players/1/queue/items',
      'POST',
      credential,
      {
        references: [{ kind: 'folder', libraryId: root.id, path: '' }],
      },
      201,
    );
    assertEquals(result.count, all.length);
    assertEquals(
      result.items.map((e: { reference: { id: string } }) => e.reference.id)
        .sort(),
      all.map((s) => s.id).sort(),
    );
    const before = t.players.get(1).queueView();
    for (
      const path of [
        '../',
        '/etc',
        'Fixture Artist/../Various Artists',
        'Fixture Artist//Fixture Album',
        'C:\\Music',
      ]
    ) {
      await error(
        await t.f.json('/api/v1/players/1/queue/items', 'POST', {
          references: [{ kind: 'folder', libraryId: root.id, path }],
          clear: true,
        }, credential),
        400,
        'invalid_field',
      );
      assertEquals(t.players.get(1).queueView(), before);
    }
  } finally {
    await t.close();
  }
});

Deno.test('queue add HTTP enforces a live per-player limit atomically on every core add port and clear-first sizing', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    assertEquals(await t.f.state.getTyped('playback.queueLimit'), 8192);
    await t.f.state.set('playback.queueLimit', '3');
    const path = '/api/v1/players/1/queue/items';
    const ref = { kind: 'song', id: t.songs[0].id };
    const add = (body: unknown) =>
      t.command(path, 'POST', credential, body, 201);
    await add({ references: [ref, ref] });
    const home = t.players.get(1);
    const before = home.queueView();
    const last = home.lastCommand();
    const response = await t.f.json(
      path,
      'POST',
      { references: [ref, ref] },
      credential,
    );
    assertEquals(response.status, 409);
    const refusal = await response.json();
    assertEquals([refusal.code, refusal.details.limit], ['queue_limit', 3]);
    assertEquals(home.queueView(), before);
    assertEquals(home.lastCommand(), last);
    await assertRejects(
      async () => {
        await home.queueAdd(t.songs);
      },
      Error,
      'Queue limit',
    );
    await assertRejects(
      async () => {
        await home.queueAddSources(before.items);
      },
      Error,
      'Queue limit',
    );
    const tooMany = await t.f.json(path, 'POST', {
      references: [ref, ref, ref, ref],
      clear: true,
      startPlaying: true,
    }, credential);
    assertEquals((await tooMany.json()).code, 'queue_limit');
    assertEquals(home.queueView(), before);
    const exact = await add({ references: [ref, ref, ref], clear: true });
    assertEquals(exact.count, 3);
    assertEquals(
      (await t.read('/api/v1/players/1/queue?view=all', credential)).total,
      3,
    );
    const kitchen = await t.players.create('Kitchen');
    assertEquals(
      (await t.command(
        `/api/v1/players/${kitchen.id}/queue/items`,
        'POST',
        credential,
        { references: [ref, ref, ref] },
        201,
      )).count,
      3,
    );
    await t.f.state.set('playback.queueLimit', '4');
    assertEquals((await add({ references: [ref] })).count, 1);
    await t.persistence.drain();
    assertEquals((await t.f.store.playback.loadQueue(1)).items.length, 4);
  } finally {
    await t.close();
  }
});

Deno.test('queue limit defaults to exactly 8192 even without a settings adapter', async () => {
  const t = await setup();
  const playback = createPlayback({
    player: createPlayer(),
    library: createLibrary(t.f.store),
    nowPlaying: createNowPlaying(t.f.store),
    cfg: {},
  });
  try {
    await playback.queueAdd(Array.from({ length: 8192 }, () => t.songs[0]));
    assertEquals(playback.queueView().items.length, 8192);
    await assertRejects(
      async () => {
        await playback.queueAdd(t.songs.slice(0, 1));
      },
      Error,
      '8192',
    );
    assertEquals(playback.queueView().items.length, 8192);
  } finally {
    await playback.close();
    await t.close();
  }
});

Deno.test('queue add HTTP no-target refusal and independent AirPlay start preserve the peer', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const home = t.players.get(1);
    await home.queueAdd(t.songs);
    const body = {
      references: [{ kind: 'song' as const, id: t.songs[1].id }],
      clear: true,
      startPlaying: true,
    };
    const before = home.queueView();
    await error(
      await t.f.json('/api/v1/players/1/queue/items', 'POST', body, credential),
      409,
      'no_target',
    );
    assertEquals(home.queueView(), before);
    await t.addSpeaker('add-home-airplay', 'AirPlay');
    await t.players.join(1, 'add-home-airplay');
    await home.play();
    const kitchen = await t.players.create('Kitchen');
    await t.addSpeaker('add-kitchen-airplay', 'AirPlay');
    await t.players.join(kitchen.id, 'add-kitchen-airplay');
    const other = t.players.get(kitchen.id);
    await other.queueAdd(t.songs);
    const last = other.lastCommand();
    const response = await t.f.json(
      `/api/v1/players/${kitchen.id}/queue/items`,
      'POST',
      body,
      credential,
    );
    assertEquals(response.status, 201, await response.clone().text());
    await response.json();
    assertEquals(
      other.queueView().items.map((r) => r.reference),
      body.references,
    );
    assertEquals(other.playerView().state, 'play');
    assert(other.lastCommand() !== last);
    assertEquals(home.queueView(), before);
    assertEquals(home.playerView().state, 'play');
  } finally {
    await t.close();
  }
});

Deno.test('queue add HTTP validates complete input and keeps auth, Origin and rebased routes', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'cookie',
      'member',
      'password-member',
    );
    const path = '/api/v1/players/1/queue/items';
    const ref = { kind: 'song', id: t.songs[0].id };
    const invalid = [
      {},
      { references: [] },
      { references: [null] },
      { references: 'song' },
      { references: [{ ...ref, extra: true }] },
      { references: [{ kind: 'query', id: 'x' }] },
      { references: [{ kind: 'song', id: 1 }] },
      { references: [{ kind: 'song', id: '' }] },
      { references: [ref], where: null },
      { references: [ref], where: 'bad' },
      ...[-1, 1.5, 9007199254740992, '1'].map((position) => ({
        references: [ref],
        where: { position },
      })),
      { references: [ref], where: { position: 1, extra: 2 } },
      { references: [ref], clear: 'true' },
      { references: [ref], startPlaying: 1 },
      { references: [ref], user: 'admin' },
    ];
    for (const body of invalid) {
      const response = await t.f.json(path, 'POST', body, credential);
      assertEquals(response.status, 400, await response.clone().text());
      await response.body?.cancel();
      assertEquals(t.players.get(1).queueView().items.length, 0);
    }
    for (
      const url of [
        'file:///etc/passwd',
        'ftp://melofon.home/a',
        'not a url',
        'http://user:pass@melofon.home/a',
      ]
    ) {
      await error(
        await t.f.json(path, 'POST', {
          references: [{ kind: 'url', url }],
          clear: true,
        }, credential),
        400,
        'invalid_reference',
      );
    }
    await error(
      await t.f.json(path, 'POST', { references: [ref] }),
      401,
      'unauthenticated',
    );
    await error(
      await t.f.json(path, 'POST', { references: [ref] }, credential, null),
      403,
      'origin',
    );
    const foreign = await t.f.json(
      path,
      'POST',
      { references: [ref] },
      credential,
      'http://other.home',
    );
    assertEquals(foreign.status, 403);
    await foreign.body?.cancel();
    await error(
      await t.f.json('/api/v1/players/999/queue/items', 'POST', {
        references: [ref],
      }, credential),
      404,
      'not_found',
    );
    assertEquals(
      (await t.command(`/_melofon${path}`, 'POST', credential, {
        references: [ref],
      }, 201)).count,
      1,
    );
  } finally {
    await t.close();
  }
});

Deno.test('queue HTTP pages whole and upcoming snapshots across edits with independent player versions', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'cookie',
      'member',
      'password-member',
    );
    const path = '/api/v1/players/1';
    const kitchen = await t.players.create('Kitchen');
    const other = t.players.get(kitchen.id);
    await other.queueAdd([t.songs[1]]);
    const otherBefore = await t.read(
      `/api/v1/players/${kitchen.id}/queue`,
      credential,
    );
    const home = t.players.get(1);
    const entries = await home.queueAdd([
      t.songs[0],
      t.songs[1],
      t.songs[0],
      t.songs[1],
    ]);
    const ids = entries.map((entry) => String(entry.id));
    assertEquals(new Set(ids).size, 4);
    assert(!ids.includes(otherBefore.items[0].entryId));
    const page1 = await t.read(`${path}/queue?view=all&limit=2`, credential);
    assertEquals([
      page1.view,
      page1.startIndex,
      page1.total,
      page1.offset,
      page1.limit,
      page1.currentEntryId,
    ], ['all', 0, 4, 0, 2, null]);
    assertEquals(
      page1.items.map((item: { entryId: string }) => item.entryId),
      ids.slice(0, 2),
    );
    assertEquals(
      page1.items.map((item: { position: number }) => item.position),
      [0, 1],
    );
    assertEquals(page1.items[0].reference, { kind: 'song', id: t.songs[0].id });
    assertEquals(page1.items[0].song.id, t.songs[0].id);
    const page2 = await t.read(
      `${path}/queue?view=all&offset=2&limit=2`,
      credential,
    );
    assertEquals(page2.version, page1.version);
    assertEquals(
      page2.items.map((item: { entryId: string }) => item.entryId),
      ids.slice(2),
    );
    assertEquals(
      (await t.read(path, credential)).player.queueVersion,
      page1.version,
    );
    const added = await home.queueAdd([t.songs[0]], { position: 1 });
    const edited = await t.read(
      `${path}/queue?view=all&offset=2&limit=2`,
      credential,
    );
    assert(edited.version > page1.version);
    assertEquals(edited.total, 5);
    assertEquals(
      edited.items.map((item: { entryId: string }) => item.entryId),
      ids.slice(1, 3),
    );
    assertEquals(
      (await t.read(path, credential)).player.queueVersion,
      edited.version,
    );
    assertEquals(
      await t.read(`/api/v1/players/${kitchen.id}/queue`, credential),
      otherBefore,
    );
    const all = await t.read(`${path}/queue?view=all`, credential);
    assertEquals(all.items.map((item: { entryId: string }) => item.entryId), [
      ids[0],
      String(added[0].id),
      ...ids.slice(1),
    ]);
    for (const offset of [5, 999, 9007199254740991]) {
      const beyond = await t.read(`${path}/queue?offset=${offset}`, credential);
      assertEquals([beyond.total, beyond.items, beyond.version], [
        5,
        [],
        edited.version,
      ]);
    }
    await t.persistence.drain();
    assertEquals(
      (await t.f.store.playback.loadQueue(1)).version,
      edited.version,
    );
  } finally {
    await t.close();
  }
});

Deno.test('queue HTTP up next includes current across navigation pause stop exhaustion and clear', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const path = '/_melofon/api/v1/players/1';
    const empty = await t.read(`${path}/queue`, credential);
    assertEquals([
      empty.view,
      empty.total,
      empty.startIndex,
      empty.currentEntryId,
      empty.items,
    ], ['upNext', 0, 0, null, []]);
    const home = t.players.get(1);
    const entries = await home.queueAdd([t.songs[0], t.songs[1], t.songs[0]]);
    await t.addSpeaker('queue');
    await t.players.join(1, 'queue');
    await t.command(`${path}/play`, 'POST', credential, {});
    const first = await t.read(`${path}/queue?limit=1`, credential);
    assertEquals(first.items[0].entryId, String(entries[0].id));
    await t.command(`${path}/next`, 'POST', credential, {});
    const next = await t.read(`${path}/queue?limit=1`, credential);
    assertEquals([
      next.version,
      next.currentEntryId,
      next.startIndex,
      next.total,
    ], [first.version, String(entries[1].id), 1, 2]);
    assertEquals(next.items[0].entryId, String(entries[1].id));
    const page2 = await t.read(`${path}/queue?offset=1&limit=1`, credential);
    assertEquals([page2.items[0].entryId, page2.items[0].position], [
      String(entries[2].id),
      2,
    ]);
    const all = await t.read(`${path}/queue?view=all`, credential);
    assertEquals([all.total, all.startIndex, all.currentEntryId], [
      3,
      0,
      String(entries[1].id),
    ]);
    for (const command of ['pause', 'stop', 'restart']) {
      await t.command(`${path}/${command}`, 'POST', credential, {});
      assertEquals(await t.read(`${path}/queue?limit=1`, credential), next);
    }
    await t.command(
      path,
      'PATCH',
      credential,
      { repeat: 'all', isConsumeEnabled: true },
      200,
    );
    assertEquals(
      (await t.read(`${path}/queue`, credential)).version,
      first.version,
    );
    await t.command(`${path}/next`, 'POST', credential, {});
    await t.command(`${path}/next`, 'POST', credential, {});
    const exhausted = await t.read(`${path}/queue`, credential);
    assertEquals([
      exhausted.total,
      exhausted.startIndex,
      exhausted.currentEntryId,
    ], [3, 0, null]);
    assertEquals(exhausted.version, first.version);
    home.queueClear();
    const cleared = await t.read(`${path}/queue`, credential);
    assertEquals([cleared.total, cleared.items, cleared.currentEntryId], [
      0,
      [],
      null,
    ]);
    assert(cleared.version > exhausted.version);
    assertEquals(
      (await t.read(path, credential)).player.queueVersion,
      cleared.version,
    );
  } finally {
    await t.close();
  }
});

Deno.test('queue HTTP encodes original web references and refreshed facts without private source details', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'cookie',
      'member',
      'password-member',
    );
    const path = '/api/v1/players/1';
    const home = t.players.get(1);
    const facts = {
      kind: 'web' as const,
      url: 'http://private-source.home/resolved',
      title: 'Radio',
      artistName: null,
      durationMs: null,
      mode: 'live' as const,
      seekable: false,
      streamTitle: 'On air',
      streamUrl: 'http://private-source.home/metadata',
    };
    const station = await t.f.store.radio.create({
      name: 'Radio',
      streamUrl: facts.url,
      homePageUrl: null,
    });
    const entries = await home.queueAddSources([
      { reference: { kind: 'station', id: station.id }, facts },
      { reference: { kind: 'url', url: 'http://entered.home/radio' }, facts },
    ]);
    await t.addSpeaker('radio');
    await t.players.join(1, 'radio');
    const before = await t.read(`${path}/queue`, credential);
    assertEquals(
      before.items.map((item: { reference: unknown }) => item.reference),
      [
        { kind: 'station', id: station.id },
        { kind: 'url', url: 'http://entered.home/radio' },
      ],
    );
    assertEquals(before.items.map((item: { kind: string }) => item.kind), [
      'station',
      'url',
    ]);
    assertEquals(before.items[0].media, {
      title: 'Radio',
      artistName: null,
      durationMs: null,
      mode: 'live',
      isSeekable: false,
      streamTitle: 'On air',
    });
    assert(!JSON.stringify(before).includes('private-source'));
    assert(!JSON.stringify(before).includes('path'));
    await t.command(`${path}/play`, 'POST', credential, {});
    const activated = await t.read(`${path}/queue`, credential);
    const status = home.playerView();
    const token = home.openSource(entries[0].id, status.generation)!;
    assert(token);
    assert(home.reportSourceMetadata(token, { streamTitle: 'New title' }));
    const after = await t.read(`${path}/queue`, credential);
    assert(after.version > activated.version);
    assertEquals(after.items[0].entryId, String(entries[0].id));
    assertEquals(after.items[0].media.streamTitle, 'New title');
    assertEquals(
      (await t.read(path, credential)).player.queueVersion,
      after.version,
    );
    home.cancelSource(token);
  } finally {
    await t.close();
  }
});

Deno.test('queue HTTP validates paging and settings and requires auth but not Origin on reads', async () => {
  const t = await setup();
  try {
    await t.players.get(1).queueAdd([t.songs[0], t.songs[1], t.songs[0]]);
    await t.f.state.set('melofon.queueMaxPageRecords', '2');
    await t.f.state.set('melofon.queuePageRecords', '3');
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential } = await t.f.login(mode, 'member', 'password-member');
      const path = `${
        mode === 'cookie' ? '' : '/_melofon'
      }/api/v1/players/1/queue`;
      const page = await t.read(path, credential);
      assertEquals([page.limit, page.items.length, page.total], [2, 2, 3]);
      const read = await t.f.get(path, credential);
      assertEquals(read.status, 200);
      await read.body?.cancel();
      for (
        const query of [
          'view=bad',
          'view=',
          'view=all&view=upNext',
          'offset=-1',
          'offset=1.5',
          'offset=1e1',
          'offset=',
          'offset=9007199254740992',
          'offset=0&offset=1',
          'limit=0',
          'limit=-1',
          'limit=1.5',
          'limit=3',
          'limit=',
          'limit=1&limit=2',
          'unknown=1',
        ]
      ) {
        await error(
          await t.f.get(`${path}?${query}`, credential),
          400,
          query === 'unknown=1' ? 'unknown_field' : 'invalid_field',
        );
      }
      for (const id of ['0', '01', '-1', '1.5', '9007199254740992', '99999']) {
        await error(
          await t.f.get(`/api/v1/players/${id}/queue`, credential),
          404,
          'not_found',
        );
      }
    }
    await error(
      await t.f.get('/api/v1/players/1/queue'),
      401,
      'unauthenticated',
    );
  } finally {
    await t.close();
  }
});

Deno.test('players HTTP lifecycle is shared by cookie and Bearer users on non-loopback plain HTTP', async () => {
  const t = await setup();
  try {
    assert(
      (await Deno.resolveDns('melofon.home', 'A')).every((ip) =>
        !ip.startsWith('127.')
      ),
    );
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential } = await t.f.login(mode, 'member', 'password-member');
      const base = mode === 'cookie'
        ? '/api/v1/players'
        : '/_melofon/api/v1/players';
      assertEquals(await t.read(base, credential), {
        players: [{ id: '1', name: 'Home', isDefault: true, state: 'stopped' }],
        offset: 0,
        limit: 1,
        total: 1,
      });
      const created = await t.command(base, 'POST', credential, {
        name: ' Kitchen ',
      }, 201);
      const id = created.player.id;
      assertEquals(created, {
        player: { id, name: 'Kitchen', isDefault: false, state: 'stopped' },
      });
      const initial = (await t.read(`${base}/${id}`, credential)).player;
      assertEquals(initial.state, 'stopped');
      assertEquals(initial.current, null);
      assertEquals(initial.speakers, []);
      const renamed = await t.command(`${base}/${id}`, 'PATCH', credential, {
        name: 'Study',
      }, 200);
      assertEquals(renamed.player.name, 'Study');
      await error(
        await t.f.json(`${base}/${id}`, 'PATCH', { name: 'HOME' }, credential),
        409,
        'name_conflict',
      );
      await t.command(`${base}/${id}/default`, 'POST', credential, {});
      assertEquals(
        (await t.read(`${base}/${id}`, credential)).player.isDefault,
        true,
      );
      assertEquals(
        (await t.f.store.players.list()).find((r) => String(r.id) === id)
          ?.isDefault,
        true,
      );
      await error(
        await t.f.json(`${base}/${id}`, 'DELETE', undefined, credential),
        409,
        'default_player',
      );
      await t.command(`${base}/1/default`, 'POST', credential, {});
      await t.command(`${base}/${id}`, 'DELETE', credential);
      await error(await t.f.get(`${base}/${id}`, credential), 404, 'not_found');
      assertEquals((await t.f.store.players.list()).length, 1);
    }
  } finally {
    await t.close();
  }
});

Deno.test('players HTTP rejects unauthenticated, cross-origin, malformed and conflicting changes without mutation', async () => {
  const t = await setup();
  try {
    const base = '/api/v1/players';
    await error(await t.f.get(base), 401, 'unauthenticated');
    await error(await t.f.get(`${base}/1`), 401, 'unauthenticated');
    await error(
      await t.f.json(base, 'POST', { name: 'Denied' }),
      401,
      'unauthenticated',
    );
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential } = await t.f.login(mode, 'member', 'password-member');
      await error(
        await t.f.json(
          base,
          'POST',
          { name: 'Denied' },
          credential,
          'http://other.home',
        ),
        403,
        'origin',
      );
      await error(
        await t.f.json(base, 'POST', { name: 'home' }, credential),
        409,
        'name_conflict',
      );
      await error(
        await t.f.json(base, 'POST', { name: ' ' }, credential),
        400,
        'invalid_name',
      );
      await error(
        await t.f.json(base, 'POST', { name: 3 }, credential),
        400,
        'invalid_field',
      );
      await error(
        await t.f.json(base, 'POST', { name: 'OK', extra: true }, credential),
        400,
        'unknown_field',
      );
      await error(
        await t.f.json(`${base}/1`, 'PATCH', {}, credential),
        400,
        'invalid_field',
      );
      await error(
        await t.f.json(`${base}/1`, 'DELETE', undefined, credential),
        409,
        'last_player',
      );
      for (const id of ['0', '-1', '01', '1e0', '9007199254740992', '999']) {
        await error(
          await t.f.get(`${base}/${id}`, credential),
          404,
          'not_found',
        );
      }
      await error(
        await t.f.json(`${base}/999/default`, 'POST', {}, credential),
        404,
        'not_found',
      );
    }
    assertEquals(t.players.list().map((r) => r.name), ['Home']);
  } finally {
    await t.close();
  }
});

Deno.test('players HTTP moves and releases adopted and temporary speakers, retaining the old player bookmark', async () => {
  const t = await setup();
  try {
    const a = await t.f.login('cookie');
    const b = await t.f.login('bearer', 'member', 'password-member');
    const kitchen = await t.players.create('Kitchen');
    await t.addSpeaker('one');
    await t.addSpeaker('temporary', 'Test', false);
    const path = (id: number, speaker: string) =>
      `/api/v1/players/${id}/speakers/${speaker}`;
    await t.command(path(1, 'one'), 'PUT', a.credential, {}, 200);
    await t.players.get(1).queueAdd(t.songs, { play: true }, {
      kind: 'http',
      user: 'admin',
      userId: a.body.me.id,
    });
    await t.players.get(1).seek({ positionMs: 100 });
    const queue = t.players.get(1).queueView();
    await t.command(path(kitchen.id, 'one'), 'PUT', b.credential, {}, 200);
    await t.command(path(kitchen.id, 'one'), 'PUT', b.credential, {}, 200);
    const home = (await t.read('/api/v1/players/1', a.credential)).player;
    assertEquals(home.state, 'paused');
    assertEquals(home.positionMs, 100);
    assertEquals(home.current.entryId, String(queue.items[0].id));
    assertEquals(home.current.commander, {
      id: a.body.me.id,
      username: 'admin',
    });
    assertEquals(t.players.get(1).queueView(), queue);
    let speaker = (await t.read('/api/v1/speakers/one', a.credential)).speaker;
    assertEquals(speaker.playerId, String(kitchen.id));
    assertEquals(speaker.isLinked, true);
    await t.persistence.drain();
    assertEquals(
      (await t.f.store.speakers.loadMemberships())[0].playerId,
      kitchen.id,
    );
    await t.command(path(1, 'one'), 'DELETE', a.credential);
    assertEquals(
      t.outputs.get('one')!.playerId,
      kitchen.id,
      'scoped leave never steals another member',
    );
    await t.command(path(kitchen.id, 'one'), 'DELETE', b.credential);
    await t.command(path(kitchen.id, 'one'), 'DELETE', b.credential);
    speaker = (await t.read('/api/v1/speakers/one', b.credential)).speaker;
    assertEquals(speaker.playerId, null);
    await t.command(
      path(kitchen.id, 'temporary'),
      'PUT',
      b.credential,
      {},
      200,
    );
    assertEquals(
      (await t.f.store.speakers.loadOutputs()).length,
      1,
      'temporary membership is not saved',
    );
    await t.command(`/api/v1/players/${kitchen.id}`, 'DELETE', b.credential);
    assertEquals(t.players.freeSpeakers().map((r) => r.id).sort(), [
      'one',
      'temporary',
    ]);
    await error(
      await t.f.json(path(1, 'missing'), 'PUT', {}, a.credential),
      404,
      'not_found',
    );
    await error(
      await t.f.json(path(999, 'one'), 'DELETE', undefined, a.credential),
      404,
      'not_found',
    );
  } finally {
    await t.close();
  }
});

Deno.test('players HTTP admits disjoint AirPlay membership while another player is active', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const kitchen = await t.players.create('Kitchen');
    await t.addSpeaker('air', 'AirPlay');
    await t.addSpeaker('free-air', 'AirPlay');
    await t.addSpeaker('other');
    await t.players.join(1, 'air');
    await t.players.join(kitchen.id, 'other');
    await t.players.get(1).queueAdd(t.songs, { play: true });
    await t.players.get(kitchen.id).queueAdd(t.songs, { play: true });
    await t.command('/api/v1/players/1', 'PATCH', credential, {
      name: 'Living room',
    }, 200);
    const response = await t.f.json(
      `/api/v1/players/${kitchen.id}/speakers/free-air`,
      'PUT',
      {},
      credential,
    );
    assertEquals(response.status, 200, await response.clone().text());
    const body = await response.json();
    assertEquals(Object.keys(body), ['speaker']);
    assertEquals(body.speaker.id, 'free-air');
    assertEquals(outputPlayerId(t.outputs.get('free-air')!), kitchen.id);
    assertEquals(outputPlayerId(t.outputs.get('air')!), 1);
    assertEquals(t.players.get(1).playerView().state, 'play');
    assertEquals(t.players.get(kitchen.id).playerView().state, 'play');
  } finally {
    await t.close();
  }
});

async function waitFor(condition: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert(Date.now() < deadline, 'players event timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

Deno.test('a second user socket sees lifecycle, keyed player queue modes volume and speaker invalidations', async () => {
  const t = await setup();
  let ws: WebSocket | undefined;
  const frames: { type: string; events?: Record<string, Invalidation> }[] = [];
  function sawChange(collection: string, id?: string, aspect?: string) {
    return frames.some(({ events }) => {
      const change = events?.[collection];
      return change && (id === undefined || change.ids.includes(id)) &&
        (aspect === undefined || change.aspects.includes(aspect));
    });
  }
  try {
    const actor = await t.f.login('cookie');
    const observer = await t.f.login('bearer', 'member', 'password-member');
    ws = new WebSocket(t.f.origin.replace('http:', 'ws:') + '/api/v1/events', {
      headers: {
        Authorization: `Bearer ${observer.credential}`,
        Origin: t.f.origin,
      },
    });
    ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
    await waitFor(() => frames.some((f) => f.type === 'hello'));
    const changed = async (
      collection: string,
      id?: string,
      aspect?: string,
    ) => {
      await waitFor(() => sawChange(collection, id, aspect));
      frames.length = 0;
    };
    const { player } = await t.command(
      '/api/v1/players',
      'POST',
      actor.credential,
      { name: 'Kitchen' },
      201,
    );
    await changed('players', String(player.id), 'list');
    await t.addSpeaker('speaker');
    await t.command(
      `/api/v1/players/${player.id}/speakers/speaker`,
      'PUT',
      actor.credential,
      {},
      200,
    );
    await changed('speakers');
    const playback = t.players.get(Number(player.id));
    await playback.queueAdd(t.songs, { play: true });
    await waitFor(() =>
      sawChange('players', String(player.id), 'state') &&
      sawChange('queue', String(player.id))
    );
    frames.length = 0;
    playback.setRepeat('all');
    await changed('players', String(player.id), 'options');
    playback.setVolume({ volume: 30 });
    await changed('players', String(player.id), 'volume');
    await t.command(`/api/v1/players/${player.id}`, 'PATCH', actor.credential, {
      name: 'Study',
    }, 200);
    await waitFor(() => sawChange('now-playing'));
    await changed('players', String(player.id), 'list');
    assertEquals(
      (await t.read(`/api/v1/players/${player.id}`, observer.credential)).player
        .name,
      'Study',
    );
    const editPath = `/api/v1/players/${player.id}/queue`;
    const first = playback.queueView().items[0].id;
    await t.command(`${editPath}/items/${first}`, 'PATCH', actor.credential, {
      position: 1,
    }, 200);
    await changed('queue', String(player.id));
    assertEquals(
      (await t.read(`${editPath}?view=all`, observer.credential)).items[1]
        .entryId,
      String(first),
    );
    await t.command(`${editPath}/items/${first}`, 'DELETE', actor.credential);
    await waitFor(() =>
      sawChange('players', String(player.id), 'state') &&
      sawChange('queue', String(player.id))
    );
    frames.length = 0;
    await t.command(editPath, 'DELETE', actor.credential);
    await waitFor(() =>
      sawChange('players', String(player.id), 'state') &&
      sawChange('queue', String(player.id))
    );
    frames.length = 0;
    assertEquals((await t.read(editPath, observer.credential)).total, 0);
    for (const mode of ['replace', 'add']) {
      await t.command(`${editPath}/copy/${mode}`, 'POST', actor.credential, {
        targetPlayerId: '1',
      });
      await waitFor(() =>
        sawChange('players', String(player.id), 'state') &&
        sawChange('queue', '1') &&
        (mode === 'add' || sawChange('players', '1', 'state'))
      );
      frames.length = 0;
      assertEquals(
        (await t.read('/api/v1/players/1/queue', observer.credential)).total,
        0,
      );
    }
    await t.command(
      `/api/v1/players/${player.id}/default`,
      'POST',
      actor.credential,
      {},
    );
    await waitFor(() =>
      sawChange('queue', String(player.id)) &&
      ['list', 'state', 'volume', 'options'].every((aspect) =>
        sawChange('players', String(player.id), aspect)
      )
    );
    frames.length = 0;
    await t.command('/api/v1/players/1/default', 'POST', actor.credential, {});
    await changed('players', '1', 'list');
    await t.command(`/api/v1/players/${player.id}`, 'DELETE', actor.credential);
    await changed('players', String(player.id), 'list');
    await error(
      await t.f.get(`/api/v1/players/${player.id}`, observer.credential),
      404,
      'not_found',
    );
  } finally {
    if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
    if (ws) await waitFor(() => ws!.readyState === WebSocket.CLOSED);
    await t.close();
  }
});

Deno.test('playback song artwork matches the catalog under the public prefix', async () => {
  const t = await setup();
  try {
    const music = `${t.dir}/artwork-library`;
    for (const name of ['Covered', 'Bare']) {
      await Deno.mkdir(`${music}/${name}`, { recursive: true });
      await tagged(`${music}/${name}/song.mp3`, { TALB: name, TIT2: name });
    }
    const cover = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    await Deno.writeFile(`${music}/Covered/cover.jpg`, cover);
    await createLibraries(t.f.store).add('Artwork', music);
    await scanLibrary(t.f.store);
    const preview = {
      thumbHash: '1QcSHQRnh493V4dIh4eXh1h4kJUI',
      dominantColor: '#123456',
    };
    await t.f.store.artwork.savePreviews(
      new Map([[await imageHash(cover), preview]]),
    );
    await t.f.state.set('server.baseUrl', '/music');
    const { credential, body } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    assert(!body.me.rights.includes('admin.proposals'));
    const base = '/music/api/v1';
    const read = async (path: string) => {
      const response = await t.f.get(`${base}${path}`, credential);
      assertEquals(response.status, 200, await response.clone().text());
      return await response.json();
    };
    const library = createLibrary(t.f.store);
    const rows = await library.listSongs({ size: 20, offset: 0 });
    const coveredRow = rows.find((song) => song.title === 'Covered')!;
    const bareRow = rows.find((song) => song.title === 'Bare')!;
    const { song: covered } = await read(`/songs/${coveredRow.id}`);
    const { song: bare } = await read(`/songs/${bareRow.id}`);
    assert(covered.artwork);
    assertEquals(bare.artwork, null);
    assertEquals(covered.artwork.thumbHash, preview.thumbHash);
    assertEquals(covered.artwork.dominantColor, preview.dominantColor);
    const url = new URL(covered.artwork.url, t.f.origin);
    assertEquals(url.pathname, `/music/api/v1/artwork/song%3A${covered.id}`);
    assert(covered.artwork.version);
    assertEquals(url.searchParams.get('v'), covered.artwork.version);

    await t.addSpeaker('room');
    await t.players.join(1, 'room');
    const home = t.players.get(1);
    await home.queueAdd([coveredRow, bareRow], { play: true });
    await t.players.playback.reportPlayback({
      username: 'member',
      client: 'Phone',
      trackId: bare.id,
      state: 'playing',
      positionMs: 0,
      playbackRate: 1,
      source: 'melofon',
      ignoreScrobble: true,
    });
    const { player } = await read('/players/1');
    assertEquals(player.current.song.artwork, covered.artwork);
    const { items } = await read('/players/1/queue?view=all');
    assertEquals(
      items.map(({ song }: { song: { artwork: unknown } }) => song.artwork),
      [covered.artwork, null],
    );
    const { nowPlaying } = await read('/now-playing');
    for (
      const [source, expected] of [
        ['server', covered.artwork],
        ['app', null],
      ]
    ) {
      const row = nowPlaying.find((row: { playbackSource: string }) =>
        row.playbackSource === source
      );
      assert(row);
      assertEquals(row.song.artwork, expected);
    }
  } finally {
    await t.close();
  }
});

Deno.test('household HTTP identifies each server player while OpenSubsonic retains its shape and disjoint integer ids', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'cookie',
      'member',
      'password-member',
    );
    const kitchen = await t.players.create('Kitchen');
    for (const id of [1, kitchen.id]) {
      await t.addSpeaker(`speaker-${id}`);
      await t.players.join(id, `speaker-${id}`);
      await t.players.get(id).queueAdd([t.songs[id === 1 ? 0 : 1]], {
        play: true,
      }, { kind: 'http', user: 'member', peer: 'private-peer' });
    }
    await t.players.playback.reportPlayback({
      username: 'member',
      client: 'Phone',
      trackId: t.songs[0].id,
      state: 'playing',
      positionMs: 0,
      playbackRate: 1,
      source: 'melofon',
      ignoreScrobble: true,
    });
    const before = await t.read('/api/v1/now-playing', credential);
    const rows = before.nowPlaying;
    assertEquals(
      rows.filter((r: { playbackSource: string }) =>
        r.playbackSource === 'server'
      ).map((
        r: { playerId: string; playerName: string },
      ) => [r.playerId, r.playerName]),
      [['1', 'Home'], [String(kitchen.id), 'Kitchen']],
    );
    const app = rows.find((r: { playbackSource: string }) =>
      r.playbackSource === 'app'
    );
    assertEquals(typeof app.appPlayerId, 'string');
    const appPlayerId = Number(app.appPlayerId);
    assert(appPlayerId > 0);
    for (
      const privateValue of [
        t.dir,
        'private-peer',
        ...t.songs.map((s) => s.path),
      ]
    ) assert(!JSON.stringify(before).includes(privateValue));
    await t.command(`/api/v1/players/${kitchen.id}`, 'PATCH', credential, {
      name: 'Study',
    }, 200);
    assertEquals(
      (await t.read('/api/v1/now-playing', credential)).nowPlaying[1]
        .playerName,
      'Study',
    );
    const response = await t.f.get(
      '/rest/getNowPlaying?' +
        new URLSearchParams({
          u: 'admin',
          p: 'password-admin',
          c: 'Test',
          v: '1.16.1',
          f: 'json',
        }),
    );
    const body = (await response.json())['subsonic-response'];
    assertEquals(body.status, 'ok');
    const entries = body.nowPlaying.entry;
    assertEquals(entries.map((r: { playerId: number }) => r.playerId), [
      0,
      1 - kitchen.id,
      appPlayerId,
    ]);
    assertEquals(entries.map((r: { playerName: string }) => r.playerName), [
      'Home',
      'Study',
      'Phone',
    ]);
    for (const entry of entries) {
      assertEquals(typeof entry.id, 'string');
      assertEquals(typeof entry.username, 'string');
      assertEquals(typeof entry.minutesAgo, 'number');
      assert(!('serverPlayerId' in entry));
      assert(!('speakers' in entry));
      assert(!('commander' in entry));
      assert(!('kind' in entry));
    }
  } finally {
    await t.close();
  }
});

Deno.test('player commands HTTP preserve per-player bookmarks, previous/restart semantics and authenticated provenance', async () => {
  const t = await setup();
  try {
    const kitchen = await t.players.create('Kitchen');
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential, body } = await t.f.login(
        mode,
        'member',
        'password-member',
      );
      const base = mode === 'cookie' ? '/api/v1' : '/_melofon/api/v1';
      const id = mode === 'cookie' ? 1 : kitchen.id;
      const path = `${base}/players/${id}`;
      await t.addSpeaker(`speaker-${id}`);
      await t.players.join(id, `speaker-${id}`);
      const entries = await t.players.get(id).queueAdd(t.songs);
      const other = t.players.get(id === 1 ? kitchen.id : 1);
      const otherBefore = other.playerView();
      const otherCommand = other.lastCommand();
      const state = async () => (await t.read(path, credential)).player;
      const command = (name: string, body: unknown = {}) =>
        t.command(`${path}/${name}`, 'POST', credential, body);
      await command('play');
      assertEquals((await state()).state, 'playing');
      assertEquals((await state()).current.entryId, String(entries[0].id));
      await command('seek', { positionMs: 100 });
      assertEquals((await state()).positionMs, 100);
      await command('seek', { seekMs: 25 });
      assertEquals((await state()).positionMs, 125);
      await command('seek', { seekMs: -50 });
      assertEquals((await state()).positionMs, 75);
      await command('pause');
      assertEquals([(await state()).state, (await state()).positionMs], [
        'paused',
        75,
      ]);
      await command('restart');
      assertEquals([(await state()).state, (await state()).positionMs], [
        'paused',
        0,
      ]);
      await command('play');
      await t.command(path, 'PATCH', credential, { repeat: 'single' }, 200);
      await command('next');
      assertEquals((await state()).current.entryId, String(entries[1].id));
      await command('seek', { positionMs: 150 });
      await command('restart');
      assertEquals((await state()).current.entryId, String(entries[1].id));
      assertEquals([(await state()).state, (await state()).positionMs], [
        'playing',
        0,
      ]);
      await command('previous');
      assertEquals((await state()).current.entryId, String(entries[0].id));
      await command('seek', { positionMs: 100 });
      await command('previous');
      assertEquals((await state()).current.entryId, String(entries[0].id));
      assertEquals((await state()).positionMs, 0);
      await command('seek', { positionMs: 100 });
      await command('stop');
      const stopped = await state();
      assertEquals([stopped.state, stopped.positionMs], ['stopped', 100]);
      assertEquals(stopped.current.entryId, String(entries[0].id));
      assert(!('state' in stopped.current));
      assertEquals(stopped.speakers[0].id, `speaker-${id}`);
      const { players } = await t.read(`${base}/players`, credential);
      assertEquals(
        players.find((row: { id: string }) => row.id === String(id))?.state,
        'stopped',
      );
      const { nowPlaying } = await t.read(`${base}/now-playing`, credential);
      const row = nowPlaying.find((row: { playerId?: string }) =>
        row.playerId === String(id)
      );
      assert(row);
      assertEquals([row.state, row.positionMs, row.song.id], [
        'stopped',
        100,
        t.songs[0].id,
      ]);
      await command('play');
      assertEquals([(await state()).state, (await state()).positionMs], [
        'playing',
        100,
      ]);
      assertEquals((await state()).current.commander, {
        id: body.me.id,
        username: 'member',
      });
      const provenance = t.players.get(id).lastCommand()!.source;
      assertEquals(provenance.kind, 'http');
      assertEquals(provenance.via, 'melofon');
      assertEquals(provenance.user, 'member');
      assertEquals(provenance.userAgent, 'Melofon API test');
      assert(provenance.peer);
      assertEquals(other.playerView(), otherBefore);
      assertEquals(other.lastCommand(), otherCommand);
    }
  } finally {
    await t.close();
  }
});

Deno.test('write contract: transport returns 204 and state is read from player detail', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const path = '/api/v1/players/1';
    await t.addSpeaker('transport');
    await t.players.join(1, 'transport');
    await t.players.get(1).queueAdd(t.songs, { play: true });
    assertEquals((await t.read(path, credential)).player.state, 'playing');
    const response = await t.f.json(`${path}/pause`, 'POST', {}, credential);
    assertEquals(response.status, 204);
    assertEquals(response.body, null);
    assertEquals((await t.read(path, credential)).player.state, 'paused');
    assertEquals(
      (await t.f.json(`${path}/stop`, 'POST', {}, credential)).status,
      204,
    );
    assertEquals((await t.read(path, credential)).player.state, 'stopped');
    assertEquals(
      (await t.f.json(`${path}/pause`, 'POST', {}, credential)).status,
      204,
    );
    assertEquals((await t.read(path, credential)).player.state, 'stopped');
  } finally {
    await t.close();
  }
});

Deno.test('write contract: zero-argument commands accept no body or a JSON object', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login('bearer');
    const player = '/api/v1/players/1';
    const headers = { Authorization: `Bearer ${credential}` };
    await t.addSpeaker('empty-body');

    for (
      const send of [
        (path: string, method: string) =>
          t.f.request(path, { method, headers }),
        (path: string, method: string) =>
          t.f.json(path, method, {}, credential),
      ]
    ) {
      const membership = await send(`${player}/speakers/empty-body`, 'PUT');
      assertEquals(membership.status, 200, await membership.clone().text());
      assertEquals((await membership.json()).speaker.id, 'empty-body');
      await t.players.get(1).queueAdd(t.songs, { play: true, clear: true });
      const pause = await send(`${player}/pause`, 'POST');
      assertEquals(pause.status, 204, await pause.clone().text());
      assertEquals((await t.read(player, credential)).player.state, 'paused');
      await t.command(`${player}/speakers/empty-body`, 'DELETE', credential);
    }

    await error(
      await t.f.request(`${player}/pause`, {
        method: 'POST',
        headers,
        body: new TextEncoder().encode('{}'),
      }),
      415,
      'unsupported_media_type',
    );
    await error(
      await t.f.json(`${player}/pause`, 'POST', undefined, credential),
      400,
      'not_json',
    );
    await error(
      await t.f.request(`${player}/seek`, { method: 'POST', headers }),
      415,
      'unsupported_media_type',
    );
    await error(
      await t.f.json(`${player}/seek`, 'POST', undefined, credential),
      400,
      'not_json',
    );
  } finally {
    await t.close();
  }
});

Deno.test('player command HTTP validates bodies, methods, authentication and Origin before mutation', async () => {
  const t = await setup();
  try {
    const base = '/api/v1/players/1';
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential } = await t.f.login(mode, 'member', 'password-member');
      const before = t.players.get(1).lastCommand();
      for (
        const action of [
          'play',
          'pause',
          'stop',
          'next',
          'previous',
          'restart',
          'seek',
        ]
      ) {
        const body = action === 'seek' ? { positionMs: 0 } : {};
        await error(
          await t.f.json(`${base}/${action}`, 'POST', body),
          401,
          'unauthenticated',
        );
        await error(
          await t.f.json(
            `${base}/${action}`,
            'POST',
            body,
            credential,
            'http://other.home',
          ),
          403,
          'origin',
        );
        await error(
          await t.f.json(
            `${base}/${action}`,
            'POST',
            { ...body, extra: true },
            credential,
          ),
          400,
          'unknown_field',
        );
        await error(
          await t.f.json(
            `/api/v1/players/999/${action}`,
            'POST',
            body,
            credential,
          ),
          404,
          'not_found',
        );
        await error(
          await t.f.json(
            `/api/v1/players/01/${action}`,
            'POST',
            body,
            credential,
          ),
          404,
          'not_found',
        );
        const read = await t.f.get(`${base}/${action}`, credential);
        assertEquals(read.status, 405);
        await read.body?.cancel();
      }
      for (
        const body of [
          {},
          { positionMs: 1, seekMs: 2 },
          { positionMs: -1 },
          { positionMs: 0.5 },
          { positionMs: '2' },
          { seekMs: null },
          { seekMs: 0.5 },
          { seekMs: 9007199254740992 },
        ]
      ) {
        await error(
          await t.f.json(`${base}/seek`, 'POST', body, credential),
          400,
          'invalid_field',
        );
      }
      const noOrigin = await t.f.json(
        `${base}/pause`,
        'POST',
        {},
        credential,
        null,
      );
      if (mode === 'cookie') await error(noOrigin, 403, 'origin');
      else {
        assertEquals(noOrigin.status, 204);
        await noOrigin.body?.cancel();
      }
      if (mode === 'cookie') {
        assertEquals(t.players.get(1).lastCommand(), before);
      }
    }
  } finally {
    await t.close();
  }
});

Deno.test('player modes HTTP validates the whole PATCH, persists modes per player and notifies another user', async () => {
  const t = await setup();
  let ws: WebSocket | undefined;
  try {
    const actor = await t.f.login('cookie', 'member', 'password-member');
    const observer = await t.f.login('bearer');
    const kitchen = await t.players.create('Kitchen');
    const frames: { type: string; events?: Record<string, Invalidation> }[] =
      [];
    ws = new WebSocket(t.f.origin.replace('http:', 'ws:') + '/api/v1/events', {
      headers: {
        Authorization: `Bearer ${observer.credential}`,
        Origin: t.f.origin,
      },
    });
    ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
    await waitFor(() => frames.some((f) => f.type === 'hello'));
    const path = `/api/v1/players/${kitchen.id}`;
    for (
      const body of [
        { repeat: true },
        { repeat: 'one' },
        { repeat: null },
        { isConsumeEnabled: 1 },
        { isConsumeEnabled: null },
        { name: 'Changed', repeat: 'all', isConsumeEnabled: 'yes' },
        { repeat: 'all', isShuffleEnabled: 'yes' },
        { repeat: 'all', unexpected: true },
      ]
    ) {
      await error(
        await t.f.json(path, 'PATCH', body, actor.credential),
        400,
        'unexpected' in body ? 'unknown_field' : 'invalid_field',
      );
    }
    await error(
      await t.f.json(
        path,
        'PATCH',
        { name: 'Home', isConsumeEnabled: true },
        actor.credential,
      ),
      409,
      'name_conflict',
    );
    assertEquals(t.players.list()[1].name, 'Kitchen');
    assertEquals(t.players.get(kitchen.id).playerView().repeat, 'off');
    assertEquals(t.players.get(kitchen.id).playerView().consume, false);
    await error(
      await t.f.json(path, 'PATCH', { repeat: 'all' }),
      401,
      'unauthenticated',
    );
    await error(
      await t.f.json(
        path,
        'PATCH',
        { repeat: 'all' },
        actor.credential,
        'http://other.home',
      ),
      403,
      'origin',
    );
    for (const repeat of ['all', 'single', 'off']) {
      const { player } = await t.command(path, 'PATCH', actor.credential, {
        repeat,
      }, 200);
      assertEquals(player.repeat, repeat);
    }
    const { player } = await t.command(path, 'PATCH', actor.credential, {
      name: 'Study',
      repeat: 'single',
      isConsumeEnabled: true,
    }, 200);
    assertEquals([player.name, player.repeat, player.isConsumeEnabled], [
      'Study',
      'single',
      true,
    ]);
    await waitFor(() =>
      frames.some((f) =>
        f.events?.players?.aspects.includes('options') &&
        f.events.players.ids.includes(String(kitchen.id))
      )
    );
    const visible = (await t.read(path, observer.credential)).player;
    assertEquals([visible.repeat, visible.isConsumeEnabled], ['single', true]);
    await t.persistence.drain();
    const saved = await t.f.store.playback.loadPlayerState(kitchen.id);
    assertEquals([saved?.repeat, saved?.consume], ['single', true]);
    assertEquals(t.players.get(1).playerView().repeat, 'off');
    assertEquals(t.players.get(1).playerView().consume, false);
    assertEquals(
      t.players.get(kitchen.id).lastCommand()?.source.user,
      'member',
    );
    await t.command(
      path,
      'PATCH',
      observer.credential,
      { isConsumeEnabled: false },
      200,
    );
    assertEquals(
      (await t.read(path, actor.credential)).player.isConsumeEnabled,
      false,
    );
  } finally {
    if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
    if (ws) await waitFor(() => ws!.readyState === WebSocket.CLOSED);
    await t.close();
  }
});

Deno.test('player command HTTP returns no_target then commands disjoint AirPlay without mutating the peer', async () => {
  const t = await setup();
  try {
    const { credential } = await t.f.login(
      'bearer',
      'member',
      'password-member',
    );
    const kitchen = await t.players.create('Kitchen');
    const playback = t.players.get(kitchen.id);
    await playback.queueAdd(t.songs);
    for (
      const [action, body] of [['play', {}], ['next', {}], ['previous', {}], [
        'seek',
        { positionMs: 100 },
      ]] as const
    ) {
      await error(
        await t.f.json(
          `/api/v1/players/${kitchen.id}/${action}`,
          'POST',
          body,
          credential,
        ),
        409,
        'no_target',
      );
      assertEquals(playback.playerView().state, 'stop');
      assertEquals(playback.playerView().current, null);
    }
    for (const id of [1, kitchen.id]) {
      await t.addSpeaker(`air-${id}`, 'AirPlay');
      await t.players.join(id, `air-${id}`);
    }
    await t.players.get(1).queueAdd(t.songs);
    await t.command('/api/v1/players/1/play', 'POST', credential, {});
    await t.command('/api/v1/players/1', 'PATCH', credential, {
      name: 'Living room',
    }, 200);
    const before = t.players.get(1).playerView();
    const queue = playback.queueView();
    for (
      const [action, body] of [['play', {}], ['next', {}], ['previous', {}], [
        'seek',
        { seekMs: 100 },
      ]] as const
    ) {
      const response = await t.f.json(
        `/api/v1/players/${kitchen.id}/${action}`,
        'POST',
        body,
        credential,
      );
      assertEquals(response.status, 204, await response.text());
      assertEquals(playback.playerView().state, 'play');
      assertEquals(playback.queueView(), queue);
      assertEquals(t.players.get(1).playerView(), before);
    }
    await t.command('/api/v1/players/1/stop', 'POST', credential, {});
    await t.command(
      `/api/v1/players/${kitchen.id}/play`,
      'POST',
      credential,
      {},
    );
    assertEquals(
      (await t.read(`/api/v1/players/${kitchen.id}`, credential)).player.state,
      'playing',
    );
  } finally {
    await t.close();
  }
});
