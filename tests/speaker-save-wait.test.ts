import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { createAirplayDevices } from '../src/boots/airplay-device.ts';
import { createOutputs, type PersistedOutput } from '../src/player.ts';
import { createPersistence } from '../src/persistence.ts';
import { createSpeakers } from '../src/speakers.ts';
import { createArtwork } from '../src/artwork.ts';
import { createLibrary } from '../src/library.ts';
import { createPlaybackSource } from '../src/playback-source.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { openStore } from '../src/store/index.ts';
import type { AdoptedSpeakerSnapshot } from '../src/store/speakers.ts';
import { apiFixture } from './helpers/api.ts';
import { concurrentFixture } from './helpers/concurrent-playback.ts';
import { episodeFixture } from './helpers/episode-playback.ts';
import { people } from './helpers/podcast-progress-control.ts';
import { receiver } from './helpers/speaker-consumer.ts';

const row: PersistedOutput = {
  id: '1',
  name: 'Receiver',
  type: 'AirPlay',
  host: '127.0.0.1',
  port: 7000,
  volume: 40,
  selected: true,
};

Deno.test({
  name:
    'held acquired speaker preferences do not hold HTTP play or its completed preflight',
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const t = await episodeFixture([4410, 4410], [44100 * 3 + 77]);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const armed = Promise.withResolvers<void>();
  const originalTimeout = globalThis.setTimeout;
  const f = t.f.server.f;
  const store = f.store;
  const save = store.speakers.saveAdopted;
  const saveOutput = store.playback.saveOutput;
  let expire!: () => void;
  let request: Promise<Response> | undefined;
  let held = false;
  async function holdFacts(
    snapshot: { id: string; receiverIdentity?: string },
  ) {
    if (snapshot.id === '1' && snapshot.receiverIdentity !== undefined) {
      held = true;
      entered.resolve();
      await release.promise;
      held = false;
    }
  }
  try {
    const { alice, aliceCredential } = await people(f);
    await alice('/players/1/queue/items', 'POST', {
      references: t.episodes.slice(0, 1),
      clear: true,
      startPlaying: false,
    });
    await t.f.persistence.drain();
    store.speakers.saveAdopted = async (snapshot, records) => {
      await holdFacts(snapshot);
      await save(snapshot, records);
    };
    store.playback.saveOutput = async (snapshot) => {
      await holdFacts(snapshot);
      await saveOutput(snapshot);
    };
    globalThis.setTimeout = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (
        delay === 5000 && new Error().stack?.includes('/src/speakers.ts:')
      ) {
        expire = () => callback(...args);
        armed.resolve();
        return originalTimeout(() => {}, 2147483647);
      }
      return originalTimeout(callback, delay, ...args);
    }) as typeof setTimeout;
    request = f.json('/api/v1/players/1/play', 'POST', {}, aliceCredential);
    await entered.promise;
    await armed.promise;
    // A real HTTP round trip lets the fixture's immediate DNS result publish.
    const health = await f.request('/_/health');
    assertEquals(await health.json(), { ok: true });
    assertEquals(t.f.devices.describe('1').preparation.state, 'ready');
    const response = await request;
    await response.text();
    assertEquals(response.status, 204);
    assert(held, 'play responded before preference storage was released');
    expire();
    assertEquals(t.f.players.get(1).playerView().state, 'play');
    assertEquals(t.f.devices.describe('1').preparation.state, 'ready');
    release.resolve();
    await t.f.persistence.drain();
    const saved = (await store.speakers.loadAdopted()).filter((r) =>
      r.id === '1'
    );
    assertEquals(saved.length, 1);
    assertEquals(saved[0].receiverIdentity, '1');
    assertEquals(saved[0].model, 'AppleTV3,1');
    assertEquals(
      (await store.speakers.loadMemberships()).find((r) => r.speakerId === '1')
        ?.playerId,
      1,
    );
    await alice('/players/1/pause', 'POST', {});
  } finally {
    release.resolve();
    globalThis.setTimeout = originalTimeout;
    if (request) {
      const response = await request.catch(() => undefined);
      if (response && !response.bodyUsed) await response.body?.cancel();
    }
    store.speakers.saveAdopted = save;
    store.playback.saveOutput = saveOutput;
    await t.close();
  }
});

Deno.test({
  name:
    'populated queue Play uses boot-ready settings and shuffle while an unrelated SQL slot is held',
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  // Episode resume/media lookup has its own SQL dependency (await audit #7).
  // Use the household fixture's existing song queue to isolate settings/preflight.
  const t = await concurrentFixture([44100 * 3 + 77, 4410], {
    services({ store, state }, media) {
      return Promise.resolve({
        app: {},
        playback: { state },
        sources: createPlaybackSource({ media }),
        artwork: createArtwork(createLibrary(store)),
        close: () => Promise.resolve(),
      });
    },
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let slot: Promise<void> | undefined;
  let request: Promise<Response> | undefined;
  try {
    await t.initialize();
    const f = t.server.f;
    const { alice, aliceCredential } = await people(f);
    await alice('/players/1/speakers/2', 'DELETE');
    const speakers = createSpeakers({
      outputs: t.outputs,
      adapterView: t.devices.describe,
      prepare: t.devices.preparePlayback,
      state: f.state,
    });
    await f.state.getTyped('speakers.preparationSeconds');
    assertEquals(await t.players.get(1).shuffleMethod(), 'melofon');
    await t.persistence.drain();
    slot = engineForTesting(f.store).exclusive(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    await speakers.preparePlayback(new AbortController().signal);
    assertEquals(await t.players.get(1).shuffleMethod(), 'melofon');
    request = f.json('/api/v1/players/1/play', 'POST', {}, aliceCredential);
    const response = await request;
    await response.text();
    assertEquals(response.status, 204);
    assertEquals(t.devices.describe('1').preparation.state, 'ready');
    assertEquals(t.players.get(1).playerView().state, 'play');
    release.resolve();
    await slot;
    await t.persistence.drain();
    await alice('/players/1/pause', 'POST', {});
  } finally {
    release.resolve();
    await slot;
    if (request) {
      const response = await request.catch(() => undefined);
      if (response && !response.bodyUsed) await response.body?.cancel();
    }
    await t.close();
  }
});

Deno.test('failed preparation refresh retains FIFO preferences and HTTP health through its injected retry', async () => {
  const scheduled = Promise.withResolvers<() => void>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writes: string[] = [];
  let fail = true;
  let enabled = false;
  let persistence!: ReturnType<typeof createPersistence>;
  let outputs!: ReturnType<typeof createOutputs>;
  let devices!: ReturnType<typeof createAirplayDevices>;
  const f = await apiFixture({
    services: async ({ store }) => {
      persistence = createPersistence(
        {
          ...store,
          playback: {
            ...store.playback,
            async saveOutput(snapshot) {
              if (enabled) {
                if (fail) throw new Error('preference refresh unavailable');
                entered.resolve();
                await release.promise;
                writes.push(snapshot.name);
              }
              await store.playback.saveOutput(snapshot);
            },
          },
        },
        undefined,
        undefined,
        undefined,
        {
          set(fire) {
            scheduled.resolve(fire);
            return { cancel() {} };
          },
        },
      );
      outputs = createOutputs({ persistence });
      outputs.restore(row);
      await outputs.adopt(row.id);
      devices = createAirplayDevices({
        outputs,
        resolver: {
          resolve: () => Promise.resolve(receiver(1, 7000)),
          close() {},
        },
      });
      return { persistence, outputs };
    },
  });
  try {
    enabled = true;
    assert(await devices.preparePlayback('1', new AbortController().signal));
    const fire = await scheduled.promise;
    assertEquals(devices.describe('1').preparation.state, 'ready');
    let health = await f.request('/_/health');
    assertEquals(health.status, 503);
    assertEquals(await health.json(), {
      ok: false,
      persistence: { pendingWrites: 1 },
    });
    fail = false;
    fire();
    await entered.promise;
    outputs.register({
      ...outputs.get('1')!,
      name: 'Later preference',
      volume: 72,
    });
    health = await f.request('/_/health');
    assertEquals(health.status, 503);
    await health.json();
    assertEquals(persistence.hasFailedWrites(), true);
    release.resolve();
    await persistence.drain();
    assertEquals(writes, ['Receiver', 'Later preference']);
    const rows = await f.store.speakers.loadAdopted();
    assertEquals(rows.length, 1);
    assertEquals(rows[0].name, 'Later preference');
    assertEquals(rows[0].volume, 72);
    assertEquals(rows[0].receiverIdentity, '1');
    assertEquals((await f.store.speakers.loadMemberships())[0].playerId, 1);
    health = await f.request('/_/health');
    assertEquals(health.status, 200);
    assertEquals(await health.json(), { ok: true });
  } finally {
    fail = false;
    release.resolve();
    devices.close();
    await persistence.close();
    await f.close();
  }
});

Deno.test('initial adoption stays durable-first and captures temporary preparation and later live owner/volume', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'speaker-first-adoption-' });
  const store = await openStore(dir);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writes: AdoptedSpeakerSnapshot[] = [];
  const persistence = createPersistence({
    ...store,
    speakers: {
      ...store.speakers,
      async saveAdopted(snapshot, records) {
        writes.push({ ...snapshot });
        if (writes.length === 1) {
          entered.resolve();
          await release.promise;
        }
        await store.speakers.saveAdopted(snapshot, records);
      },
    },
  });
  const outputs = createOutputs({ persistence });
  outputs.register(row);
  const devices = createAirplayDevices({
    outputs,
    resolver: {
      resolve: () => Promise.resolve(receiver(1, 7000)),
      close() {},
    },
  });
  let adopting: Promise<unknown> | undefined;
  try {
    const other = await store.players.create('Other');
    assert(await devices.preparePlayback('1', new AbortController().signal));
    await persistence.drain();
    assertEquals(await store.speakers.loadAdopted(), []);
    adopting = outputs.adopt('1');
    await entered.promise;
    assertEquals(outputs.lifetime('1').adopted, false);
    assertEquals(persistence.savedOutput('1'), undefined);
    outputs.update('1', { volume: 73 });
    outputs.setMembers(other.id, ['1']);
    assertEquals(await store.speakers.loadAdopted(), []);
    release.resolve();
    await adopting;
    await persistence.drain();
    assertEquals(writes.map((r) => r.volume), [40, 73]);
    assertEquals(writes[1].playerId, other.id);
    const rows = await store.speakers.loadAdopted();
    assertEquals(rows.length, 1);
    assertEquals(rows[0].volume, 73);
    assertEquals(rows[0].receiverIdentity, '1');
    assertEquals(
      (await store.speakers.loadMemberships())[0].playerId,
      other.id,
    );
  } finally {
    release.resolve();
    await adopting;
    devices.close();
    await persistence.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('older explicit adoption completion cannot regress later accepted name, preferences or owner cache', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'speaker-adoption-order-' });
  const store = await openStore(dir);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const laterEntered = Promise.withResolvers<void>();
  const laterRelease = Promise.withResolvers<void>();
  let hold = false;
  const writes: string[] = [];
  const persistence = createPersistence({
    ...store,
    speakers: {
      ...store.speakers,
      async saveAdopted(snapshot, records) {
        if (hold) {
          entered.resolve();
          await release.promise;
        }
        writes.push(snapshot.name);
        await store.speakers.saveAdopted(snapshot, records);
      },
    },
    playback: {
      ...store.playback,
      async saveOutput(snapshot) {
        laterEntered.resolve();
        await laterRelease.promise;
        writes.push(snapshot.name);
        await store.playback.saveOutput(snapshot);
      },
    },
  });
  let adopting: Promise<void> | undefined;
  try {
    const other = await store.players.create('Other');
    await persistence.adoptOutput!(row);
    hold = true;
    adopting = persistence.adoptOutput!({ ...row, name: 'Older adoption' });
    await entered.promise;
    const newer = { ...row, name: 'Newer', volume: 83, playerId: other.id };
    persistence.saveOutput(newer);
    const newest = { ...newer, name: 'Newest', linked: false };
    persistence.saveOutput(newest);
    release.resolve();
    await adopting;
    await laterEntered.promise;
    assertEquals(persistence.savedOutput('1')?.name, 'Newest');
    assertEquals(persistence.savedOutput('1')?.playerId, other.id);
    assertEquals(persistence.savedOutput('1')?.volume, 83);
    laterRelease.resolve();
    await persistence.drain();
    assertEquals(writes, ['Receiver', 'Older adoption', 'Newer', 'Newest']);
    assertEquals((await store.speakers.loadAdopted())[0].name, 'Newest');
    assertEquals((await store.speakers.loadMemberships())[0], {
      speakerId: '1',
      playerId: other.id,
      linked: false,
    });
  } finally {
    release.resolve();
    laterRelease.resolve();
    await adopting;
    await persistence.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('identical reacquired facts and absent/default persisted preferences enqueue no writes', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'speaker-unchanged-' });
  const store = await openStore(dir);
  let writes = 0;
  const persistence = createPersistence({
    ...store,
    speakers: {
      ...store.speakers,
      async saveAdopted(snapshot, records) {
        writes++;
        await store.speakers.saveAdopted(snapshot, records);
      },
    },
    playback: {
      ...store.playback,
      async saveOutput(snapshot) {
        writes++;
        await store.playback.saveOutput(snapshot);
      },
    },
  });
  const outputs = createOutputs({ persistence });
  outputs.restore({ ...row, model: 'AppleTV3,1', receiverIdentity: '1' });
  await outputs.adopt('1');
  writes = 0;
  const devices = createAirplayDevices({
    outputs,
    resolver: {
      resolve: () => Promise.resolve(receiver(1, 7000)),
      close() {},
    },
  });
  try {
    const before = persistence.savedOutput('1')!;
    persistence.saveOutput({
      ...before,
      playerId: 1,
      linked: true,
      connectionStrategy: undefined,
    });
    for (let i = 0; i < 2; i++) {
      devices.admission.invalidate('1');
      assert(await devices.preparePlayback('1', new AbortController().signal));
    }
    await persistence.drain();
    assertEquals(writes, 0);
    assertEquals(outputs.lifetime('1'), { adopted: true, discovered: true });
  } finally {
    devices.close();
    await persistence.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

interface AdoptionStep {
  entered: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
}

/** One adopted speaker whose further adoptions each wait for their own step. */
async function heldAdoptions() {
  const dir = await Deno.makeTempDir({ prefix: 'speaker-held-adoption-' });
  const store = await openStore(dir);
  const steps: AdoptionStep[] = [];
  const waiting: AdoptionStep[] = [];
  const adoptions: Promise<void>[] = [];
  const writes: string[] = [];
  const failing = { preferences: false };
  const persistence = createPersistence(
    {
      ...store,
      speakers: {
        ...store.speakers,
        async saveAdopted(snapshot, records) {
          const step = waiting.shift();
          step?.entered.resolve();
          await step?.release.promise;
          await store.speakers.saveAdopted(snapshot, records);
          writes.push(`adopt ${snapshot.volume}`);
        },
        async deleteAdopted(id) {
          const deleted = await store.speakers.deleteAdopted(id);
          writes.push('forget');
          return deleted;
        },
      },
      playback: {
        ...store.playback,
        async saveOutput(snapshot) {
          if (failing.preferences) throw new Error('storage offline');
          await store.playback.saveOutput(snapshot);
          writes.push(`save ${snapshot.volume}`);
        },
      },
    },
    { event() {} },
    undefined,
    undefined,
    // Only an explicit drain retries, so a failed save stays pending.
    { set: () => ({ cancel() {} }) },
  );
  await persistence.adoptOutput!(row);
  writes.length = 0;
  function adopt(volume: number) {
    const step = {
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    steps.push(step);
    waiting.push(step);
    const done = persistence.adoptOutput!({ ...row, volume });
    adoptions.push(done);
    return { ...step, done };
  }
  function save(volume: number) {
    persistence.saveOutput({ ...row, volume });
  }
  async function assertStored(volume: number) {
    await persistence.drain();
    assertEquals(persistence.savedOutput(row.id)?.volume, volume);
    const rows = await store.speakers.loadAdopted();
    assertEquals(rows.map((saved) => saved.volume), [volume]);
  }
  async function close() {
    failing.preferences = false;
    for (const step of steps) step.release.resolve();
    await Promise.allSettled(adoptions);
    await persistence.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
  return { persistence, writes, failing, adopt, save, assertStored, close };
}

Deno.test('a speaker changed back during its adoption keeps the last preferences', async () => {
  const t = await heldAdoptions();
  try {
    const adoption = t.adopt(70);
    await adoption.entered.promise;
    t.save(40);
    adoption.release.resolve();
    await adoption.done;
    await t.assertStored(40);
    assertEquals(t.writes, ['adopt 70', 'save 40']);
    t.save(40);
    await t.assertStored(40);
    assertEquals(t.writes, ['adopt 70', 'save 40']);
  } finally {
    await t.close();
  }
});

Deno.test('a save during a failing adoption is still queued and the failure ends the wait', async () => {
  const t = await heldAdoptions();
  try {
    const adoption = t.adopt(70);
    await adoption.entered.promise;
    t.save(40);
    adoption.release.reject(new Error('adoption failed'));
    await assertRejects(() => adoption.done, Error, 'adoption failed');
    await t.assertStored(40);
    assertEquals(t.writes, ['save 40']);
    t.save(40);
    await t.assertStored(40);
    assertEquals(t.writes, ['save 40']);
  } finally {
    await t.close();
  }
});

for (const firstFails of [false, true]) {
  Deno.test(
    `the first of two adoptions ${
      firstFails ? 'failing' : 'finishing'
    } does not end the wait for the second`,
    async () => {
      const t = await heldAdoptions();
      try {
        const first = t.adopt(70);
        const second = t.adopt(80);
        await first.entered.promise;
        if (firstFails) {
          first.release.reject(new Error('adoption failed'));
          await assertRejects(() => first.done, Error, 'adoption failed');
        } else {
          first.release.resolve();
          await first.done;
        }
        await second.entered.promise;
        const cached = firstFails ? 40 : 70;
        assertEquals(t.persistence.savedOutput(row.id)?.volume, cached);
        t.save(cached);
        second.release.resolve();
        await second.done;
        await t.assertStored(cached);
      } finally {
        await t.close();
      }
    },
  );
}

Deno.test('a speaker forgotten and added again during its adoption keeps later preferences', async () => {
  const t = await heldAdoptions();
  try {
    const old = t.adopt(70);
    await old.entered.promise;
    const forgetting = t.persistence.deleteOutput!(row.id);
    const added = t.adopt(50);
    old.release.resolve();
    await old.done;
    await forgetting;
    await added.entered.promise;
    assertEquals(t.persistence.savedOutput(row.id), undefined);
    added.release.resolve();
    await added.done;
    const again = t.adopt(60);
    await again.entered.promise;
    t.save(50);
    again.release.resolve();
    await again.done;
    await t.assertStored(50);
    t.save(50);
    await t.assertStored(50);
    assertEquals(t.writes, [
      'adopt 70',
      'forget',
      'adopt 50',
      'adopt 60',
      'save 50',
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('changing back behind a failed save stores the last preferences after the retry', async () => {
  const t = await heldAdoptions();
  try {
    t.failing.preferences = true;
    t.save(70);
    await assertRejects(
      () => t.persistence.drain(),
      Error,
      'storage offline',
    );
    assertEquals(t.persistence.savedOutput(row.id)?.volume, 70);
    t.save(40);
    t.failing.preferences = false;
    await t.assertStored(40);
    assertEquals(t.writes, ['save 70', 'save 40']);
  } finally {
    await t.close();
  }
});

Deno.test('a failed publication leaves the cache as it was, so a later save is written', async () => {
  const t = await heldAdoptions();
  function failAfterSaves() {
    t.save(60);
    t.save(70);
    throw new Error('change failed');
  }
  try {
    const before = t.persistence.savedOutput(row.id);
    assertThrows(
      () => t.persistence.publishedCommands.publish(failAfterSaves),
      Error,
      'change failed',
    );
    assertEquals(t.persistence.savedOutput(row.id), before);
    t.save(70);
    await t.assertStored(70);
    assertEquals(t.writes, ['save 70']);
  } finally {
    await t.close();
  }
});

Deno.test('a failed publication does not outrank an adoption under way', async () => {
  const t = await heldAdoptions();
  function failAfterSave() {
    t.save(60);
    throw new Error('change failed');
  }
  try {
    const adoption = t.adopt(70);
    await adoption.entered.promise;
    assertThrows(
      () => t.persistence.publishedCommands.publish(failAfterSave),
      Error,
      'change failed',
    );
    adoption.release.resolve();
    await adoption.done;
    await t.assertStored(70);
    t.save(40);
    await t.assertStored(40);
    assertEquals(t.writes, ['adopt 70', 'save 40']);
  } finally {
    await t.close();
  }
});

Deno.test('a failed publication does not bring back a speaker it has forgotten', async () => {
  const t = await heldAdoptions();
  let forgetting: Promise<void> | undefined;
  function failAfterForgetting() {
    t.save(70);
    forgetting = t.persistence.deleteOutput!(row.id);
    throw new Error('change failed');
  }
  try {
    assertThrows(
      () => t.persistence.publishedCommands.publish(failAfterForgetting),
      Error,
      'change failed',
    );
    await forgetting;
    assertEquals(t.persistence.savedOutput(row.id), undefined);
    t.save(70);
    await t.persistence.drain();
    assertEquals(t.writes, ['forget']);
  } finally {
    await forgetting;
    await t.close();
  }
});

Deno.test('a speaker changed and changed back within one publication is stored as it was', async () => {
  const t = await heldAdoptions();
  try {
    const receipt = t.persistence.publishedCommands.publish(() => {
      t.save(70);
      t.save(40);
    });
    await receipt.command;
    await receipt.saved;
    await t.assertStored(40);
    assertEquals(t.persistence.health(), { pendingWrites: 0 });
  } finally {
    await t.close();
  }
});
