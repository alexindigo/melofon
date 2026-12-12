import { assert, assertEquals } from '@std/assert';
import { apiFixture, error } from './helpers/api.ts';
import { createOutputs } from '../src/player.ts';
import { createPersistence } from '../src/persistence.ts';
import { createSpeakers } from '../src/speakers.ts';
import { createAirplayDevices } from '../src/boots/airplay-device.ts';
import { createAirplayDiscovery } from '../src/boots/airplay-mdns.ts';
import type { MdnsService } from '../src/mdns.ts';

const receiver: MdnsService = {
  name: '001122334455@Kitchen._raop._tcp.local',
  host: 'kitchen.local',
  address: '192.0.2.10',
  port: 7000,
  ttlMs: 120000,
  txt: { tp: 'UDP', am: 'AppleTV3,1' },
};

async function fixture(dir?: string) {
  let devices!: ReturnType<typeof createAirplayDevices>;
  let discovery!: ReturnType<typeof createAirplayDiscovery>;
  let outputs!: ReturnType<typeof createOutputs>;
  let persistence!: ReturnType<typeof createPersistence>;
  let announce!: (event: 'up' | 'down', service: MdnsService) => void;
  let answer: MdnsService | Promise<MdnsService> | null = null;
  let lookups = 0, starts = 0;
  let failSave = false;
  const f = await apiFixture({
    storeDir: dir,
    hats: {
      layersRoot: 'layers',
      extraPorts: 1,
      env: ([port]) => ({ MELOFON_LISTEN_owntone: `${port},${port}` }),
    },
    services: async (f) => {
      persistence = createPersistence(f.store);
      outputs = createOutputs({
        state: f.state,
        persistence: {
          ...persistence,
          adoptOutput: (row) =>
            failSave
              ? Promise.reject(new Error('private store fault'))
              : persistence.adoptOutput!(row),
        },
        notify: f.notify,
      });
      await outputs.ready();
      const saved = await persistence.loadOutputs();
      devices = createAirplayDevices({
        outputs,
        resolver: {
          resolve() {
            lookups++;
            return answer
              ? Promise.resolve(answer)
              : Promise.reject(new Error('offline'));
          },
          close() {},
        },
        spawn() {
          starts++;
          throw new Error('configuration cannot start playback');
        },
      });
      for (const row of saved) devices.register(row);
      discovery = createAirplayDiscovery({
        outputs,
        devices,
        state: f.state,
        savedOutput: (id) => persistence.savedOutput(id),
        createBrowser(callback) {
          announce = callback;
          return { resolve() {}, close() {} };
        },
      });
      await f.state.getTyped('airplay.mdns');
      return {
        outputs,
        persistence,
        airplay: devices,
        outputAdmission: devices.admission,
        speakers: createSpeakers({
          outputs,
          adapterView: (id) => ({
            preparation: devices.admission.describe(id),
          }),
          registerAddress: devices.registerAddress,
        }),
      };
    },
  });
  if (!(await f.store.users.credentials({ username: 'member' }))) {
    await f.auth.users.create(f.admin.id, {
      username: 'member',
      password: 'password-member',
      role: 'user',
    });
  }
  const { credential } = await f.login('bearer', 'member', 'password-member');
  const read = async (query = '') => {
    const r = await f.get(`/api/v1/speakers${query}`, credential);
    assertEquals(r.status, 200);
    return (await r.json()).speakers;
  };
  const write = (path: string, method: string, body: unknown) =>
    f.json(`/api/v1/speakers${path}`, method, body, credential);
  const speaker = async (response: Response, status = 200) => {
    assertEquals(response.status, status, await response.clone().text());
    return (await response.json()).speaker;
  };
  return {
    f,
    outputs,
    devices,
    persistence,
    credential,
    read,
    write,
    speaker,
    answer: (value: MdnsService | Promise<MdnsService> | null) => {
      answer = value;
    },
    announce: (value = receiver) => announce('up', value),
    withdraw: () => announce('down', receiver),
    effects: () => ({ lookups, starts }),
    failSave: (value: boolean) => {
      failSave = value;
    },
    async close() {
      discovery.close();
      devices.close();
      await persistence.drain();
      await f.close();
    },
  };
}

Deno.test('speaker writes enforce login, Origin and core input validity for cookie/Bearer members', async () => {
  const t = await fixture();
  try {
    const input = { protocol: 'airplay', address: '192.0.2.20' };
    await error(
      await t.f.json('/api/v1/speakers', 'POST', input),
      401,
      'unauthenticated',
    );
    await error(
      await t.f.json(
        '/api/v1/speakers',
        'POST',
        input,
        t.credential,
        'http://other.home',
      ),
      403,
      'origin',
    );
    for (const body of [null, [], 'x']) {
      await error(await t.write('', 'POST', body), 400, 'not_json');
    }
    for (const protocol of ['AirPlay', 'airPlay', 'AIRPLAY', ' airplay ']) {
      await error(
        await t.write('', 'POST', { ...input, protocol }),
        400,
        'invalid_field',
        'protocol',
      );
      assertEquals(await t.read(), []);
    }
    for (
      const body of [
        {},
        { ...input, protocol: 'Chromecast' },
        { ...input, address: '' },
        { ...input, address: 'http://room.home/audio' },
        { ...input, address: 'bad host' },
        { ...input, port: 0 },
        { ...input, port: 65536 },
        { ...input, port: 1.5 },
        { ...input, name: '' },
        { ...input, name: 7 },
        { ...input, connectionStrategy: 'OwnTone' },
      ]
    ) {
      await error(
        await t.write('', 'POST', body),
        400,
        'protocol' in body && body.protocol === 'Chromecast'
          ? 'unsupported_protocol'
          : 'invalid_field',
      );
    }
    await error(
      await t.write('', 'POST', { ...input, selected: true }),
      400,
      'unknown_field',
    );
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential } = await t.f.login(mode, 'member', 'password-member');
      const row = await t.speaker(
        await t.f.json('/api/v1/speakers', 'POST', input, credential),
        201,
      );
      assertEquals(row.protocol, 'airplay');
      assertEquals(row.isAdopted, true);
      assertEquals(row.isSelected, false);
      assertEquals(row.volume, 25);
      assertEquals(row.state.preparation.state, 'failed');
    }
    await error(await t.write('/missing/adopt', 'POST', {}), 404, 'not_found');
    await error(
      await t.write('/missing', 'PATCH', { connectionStrategy: 'melofon' }),
      404,
      'not_found',
    );
    assertEquals((await t.read()).length, 1);
    assertEquals(t.effects().starts, 0);
  } finally {
    await t.close();
  }
});

Deno.test('admin default speaker volume applies to new AirPlay speakers, not saved levels', async () => {
  const key = 'airplay.defaultSpeakerVolume';
  const path = '/api/v1/admin/settings';
  const dir = await Deno.makeTempDir({ prefix: 'speaker-default-volume-' });
  const patio = {
    ...receiver,
    name: '001122334466@Patio._raop._tcp.local',
    address: '192.0.2.11',
  };
  let id: string;
  try {
    const t = await fixture(dir);
    try {
      t.announce();
      const [first] = await t.read();
      id = first.id;
      assertEquals(first.volume, 25);
      await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
      t.outputs.update(id, { volume: 0 });

      const { credential } = await t.f.login('bearer');
      const readSetting = async () => {
        const response = await t.f.get(`${path}/${key}`, credential);
        assertEquals(response.status, 200);
        const { setting } = await response.json();
        return setting;
      };
      const change = (value: number) =>
        t.f.json(path, 'PATCH', { changes: [{ key, value }] }, credential);
      assertEquals((await readSetting()).value, 25);
      const changed = await change(40);
      assertEquals(changed.status, 200, await changed.text());
      for (const value of [-1, 101, 25.5]) {
        const response = await change(value);
        assertEquals(response.status, 400);
        const body = await response.json();
        assertEquals(body.code, 'invalid_field');
        assertEquals(body.details.key, key);
        assertEquals(typeof body.message, 'string');
      }
      assertEquals((await readSetting()).value, 40);

      t.announce({ ...receiver, address: '192.0.2.14' });
      t.announce(patio);
      const officeAddress = '192.0.2.12';
      t.announce({
        ...receiver,
        address: officeAddress,
        name: '001122334477@Office._raop._tcp.local',
        txt: { ...receiver.txt, pw: 'true' },
      });
      const rows = await t.read();
      assertEquals(rows.find((row: { id: string }) => row.id === id).volume, 0);
      for (const address of [patio.address, officeAddress]) {
        const row = rows.find((row: { address: string }) =>
          row.address === address
        );
        assertEquals(row.volume, 40);
      }
    } finally {
      await t.close();
    }

    const next = await fixture(dir);
    try {
      const [restored] = await next.read();
      assertEquals(restored.id, id);
      assertEquals(restored.volume, 0);
      const manual = await next.speaker(
        await next.write('', 'POST', {
          protocol: 'airplay',
          address: '192.0.2.13',
        }),
        201,
      );
      assertEquals(manual.volume, 40);
    } finally {
      await next.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('speaker HTTP address/adopt/strategy configuration is durable without selecting or adopting temporary edits', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'speaker-management-' });
  let configuredId = '', discoveredId = '';
  try {
    const t = await fixture(dir);
    try {
      await t.f.state.set('airplay.mdns', 'off');
      t.answer(receiver);
      const configured = await t.speaker(
        await t.write('', 'POST', {
          protocol: 'airplay',
          address: ' KITCHEN.local. ',
          name: 'My Kitchen',
          connectionStrategy: 'owntone',
        }),
        201,
      );
      configuredId = configured.id;
      assertEquals(configured.address, 'kitchen.local');
      assertEquals(configured.name, 'My Kitchen');
      assertEquals(configured.isAdopted, true);
      assertEquals(configured.isSelected, false);
      assertEquals(configured.state.preparation.state, 'ready');
      assertEquals(
        t.effects().lookups > 0,
        true,
        'target-only lookup works with browsing off',
      );
      const repeated = await t.speaker(
        await t.write('', 'POST', {
          protocol: 'airplay',
          address: 'kitchen.local',
        }),
        201,
      );
      assertEquals(repeated.id, configuredId);
      assertEquals(repeated.name, 'My Kitchen');
      assertEquals(repeated.airplay.connectionStrategy, 'owntone');
      await t.speaker(
        await t.write(`/${configuredId}`, 'PATCH', {
          connectionStrategy: 'melofon',
        }),
      );
      await t.f.state.set('airplay.mdns', 'on');
      t.announce({
        ...receiver,
        name: '001122334466@Office._raop._tcp.local',
        address: '192.0.2.11',
      });
      const temporary = (await t.read()).find((r: { isAdopted: boolean }) =>
        !r.isAdopted
      );
      discoveredId = temporary.id;
      const edited = await t.speaker(
        await t.write(`/${discoveredId}`, 'PATCH', {
          connectionStrategy: 'owntone',
        }),
      );
      assertEquals(edited.isAdopted, false);
      assertEquals(
        await t.f.store.speakers.loadAdopted().then((rows) => rows.length),
        1,
      );
      for (const body of [{ selected: true }, { volume: 50 }, { name: 'x' }]) {
        await error(
          await t.write(`/${discoveredId}`, 'PATCH', body),
          400,
          'unknown_field',
        );
      }
      await error(
        await t.write(`/${discoveredId}`, 'PATCH', {}),
        400,
        'invalid_field',
      );
      await error(
        await t.write(`/${discoveredId}`, 'PATCH', {
          connectionStrategy: 'bad',
        }),
        400,
        'invalid_field',
        'connectionStrategy',
      );
      for (let i = 0; i < 2; i++) {
        const adopted = await t.speaker(
          await t.write(`/${discoveredId}/adopt`, 'POST', {}),
        );
        assertEquals(adopted.isAdopted, true);
        assertEquals(adopted.isSelected, false);
      }
      assertEquals(t.effects().starts, 0);
    } finally {
      await t.close();
    }
    const next = await fixture(dir);
    try {
      const rows = await next.read();
      assertEquals(rows.length, 2);
      for (const row of rows) {
        assertEquals(row.isAdopted, true);
        assertEquals(row.isSelected, false);
        assertEquals(row.state.preparation.state, 'unresolved');
      }
      assertEquals(
        rows.find((r: { id: string }) => r.id === configuredId)
          .airplay.connectionStrategy,
        'melofon',
      );
      assertEquals(
        rows.find((r: { id: string }) => r.id === discoveredId)
          .airplay.connectionStrategy,
        'owntone',
      );
      const own = await fetch(
        `http://melofon.home:${next.f.extraPorts[0]}/api/outputs`,
      );
      assertEquals(
        (await own.json()).outputs.map((r: { id: string }) => r.id).sort(),
        rows.map((r: { id: string }) => r.id).sort(),
      );
    } finally {
      await next.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('manual and mDNS receiver identity reconcile without transferring configuration to a reused address', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'speaker-identities-' });
  let manualId = '';
  try {
    const t = await fixture(dir);
    try {
      // Offline configuration has an address identity until a receiver is acquired.
      const manual = await t.speaker(
        await t.write('', 'POST', {
          protocol: 'airplay',
          address: receiver.address,
          name: 'Saved room',
        }),
        201,
      );
      manualId = manual.id;
      t.answer(receiver);
      await t.speaker(
        await t.write('', 'POST', {
          protocol: 'airplay',
          address: receiver.address,
        }),
        201,
      );
      t.announce();
      assertEquals((await t.read()).length, 1);
      assertEquals((await t.read())[0].id, manualId);
      const alias = await t.speaker(
        await t.write('', 'POST', {
          protocol: 'airplay',
          address: 'kitchen.local',
        }),
        201,
      );
      assertEquals(alias.id, manualId);
      assertEquals((await t.read()).length, 1);
      t.outputs.update(manualId, { volume: 29 });
      t.announce({ ...receiver, address: '192.0.2.12' });
      assertEquals((await t.read()).length, 1);
      assertEquals((await t.read())[0].address, '192.0.2.12');
      assertEquals((await t.read())[0].volume, 29);
    } finally {
      await t.close();
    }
    const next = await fixture(dir);
    try {
      // Reopen must retain the receiver binding, not only its most recent IP.
      const stranger = {
        ...receiver,
        name: '001122334477@Stranger._raop._tcp.local',
        address: '192.0.2.12',
      };
      next.answer(stranger);
      const refused = await next.speaker(
        await next.write('', 'POST', {
          protocol: 'airplay',
          address: '192.0.2.12',
        }),
        201,
      );
      assertEquals(refused.id, manualId);
      assertEquals(refused.state.preparation.state, 'failed');
      next.announce(stranger);
      const rows = await next.read();
      assertEquals(rows.length, 2);
      const other = rows.find((r: { id: string }) => r.id !== manualId);
      assertEquals(other.isAdopted, false);
      assertEquals(other.volume, 25);
      assertEquals(other.isSelected, false);
      assertEquals(
        rows.find((r: { id: string }) => r.id === manualId).name,
        'Saved room',
      );
      next.announce({ ...stranger, txt: { ...stranger.txt, pw: 'true' } });
      assertEquals(
        (await next.read()).length,
        2,
        'password advertisements obey the same identity boundary',
      );
      assertEquals(next.effects().starts, 0);
    } finally {
      await next.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a previously acquired alias must identify its current receiver before changing saved configuration', async () => {
  const t = await fixture();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
    t.answer(receiver);
    assertEquals(
      (await t.speaker(
        await t.write('', 'POST', {
          protocol: 'airplay',
          address: 'alias.local',
        }),
        201,
      )).id,
      id,
    );
    t.announce({ ...receiver, address: '192.0.2.12' });
    t.outputs.update(id, { volume: 29 });
    await t.persistence.drain();
    const before = await t.f.store.speakers.loadAdopted();
    const stranger = {
      ...receiver,
      name: '001122334477@Stranger._raop._tcp.local',
    };
    t.answer(stranger);
    const fresh = await t.speaker(
      await t.write('', 'POST', {
        protocol: 'airplay',
        address: 'alias.local',
        name: 'Other room',
      }),
      201,
    );
    assert(fresh.id !== id);
    assertEquals(fresh.volume, 25);
    assertEquals(
      (await t.f.store.speakers.loadAdopted()).find((row) => row.id === id),
      before[0],
    );
    const rejected = await t.speaker(
      await t.write('', 'POST', {
        protocol: 'airplay',
        address: '192.0.2.12',
        name: 'Must not replace saved name',
      }),
      201,
    );
    assertEquals(rejected.id, id);
    assertEquals(
      (await t.f.store.speakers.loadAdopted()).find((row) => row.id === id),
      before[0],
    );
    assertEquals(t.outputs.get(id)!.name, before[0].name);
  } finally {
    await t.close();
  }
});

Deno.test('speaker HTTP adoption reports a safe durability failure and remains retryable', async () => {
  const t = await fixture();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    t.failSave(true);
    const failure = await error(
      await t.write(`/${id}/adopt`, 'POST', {}),
      500,
      'persistence_failed',
    );
    assert(!JSON.stringify(failure).includes('private store fault'));
    assertEquals((await t.read())[0].isAdopted, false);
    assertEquals(await t.f.store.speakers.loadAdopted(), []);
    t.failSave(false);
    assertEquals(
      (await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}))).isAdopted,
      true,
    );
    assertEquals((await t.f.store.speakers.loadAdopted()).length, 1);
  } finally {
    await t.close();
  }
});

Deno.test('speaker HTTP forget is durable across queued preferences, discovery and reopen', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'speaker-forget-' });
  try {
    const t = await fixture(dir);
    try {
      t.announce();
      const id = (await t.read())[0].id;
      await error(
        await t.write(`/${id}`, 'DELETE', undefined),
        409,
        'not_adopted',
      );
      await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
      t.outputs.update(id, {
        selected: true,
        volume: 24,
        connectionStrategy: 'owntone',
      });
      const response = await t.write(`/${id}`, 'DELETE', undefined);
      assertEquals(response.status, 204, await response.text());
      assertEquals(t.persistence.savedOutput(id), undefined);
      t.announce();
      const row = (await t.read())[0];
      assertEquals(row.isAdopted, false);
      assertEquals(row.isSelected, false);
      assertEquals(row.volume, 25);
      assertEquals(row.airplay.connectionStrategy, 'melofon');
      t.outputs.update(id, { selected: true, volume: 17 });
      await t.persistence.drain();
      assertEquals(await t.f.store.speakers.loadAdopted(), []);
      assertEquals(await t.f.store.playback.loadOutputs(), []);
      assertEquals(await t.f.store.speakers.loadIgnored(), []);
    } finally {
      await t.close();
    }
    const next = await fixture(dir);
    try {
      assertEquals(await next.read(), []);
      next.announce();
      assertEquals((await next.read())[0].isAdopted, false);
    } finally {
      await next.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('speaker forget enforces auth and Origin and shares durable operator deletion', async () => {
  const t = await fixture();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
    await error(
      await t.f.json(`/api/v1/speakers/${id}`, 'DELETE', undefined),
      401,
      'unauthenticated',
    );
    await error(
      await t.f.json(
        `/api/v1/speakers/${id}`,
        'DELETE',
        undefined,
        t.credential,
        'http://other.home',
      ),
      403,
      'origin',
    );
    await error(
      await t.write('/missing', 'DELETE', undefined),
      404,
      'not_found',
    );
    const response = await t.f.json(
      `/_/outputs/${id}`,
      'DELETE',
      undefined,
      undefined,
      null,
      true,
    );
    assertEquals(response.status, 200, await response.clone().text());
    await response.json();
    assertEquals(t.persistence.savedOutput(id), undefined);
    assertEquals(await t.f.store.speakers.loadAdopted(), []);
    t.announce();
    const conflict = await t.f.json(
      `/_/outputs/${id}`,
      'DELETE',
      undefined,
      undefined,
      null,
      true,
    );
    assertEquals(conflict.status, 409);
    await conflict.body?.cancel();
    await error(
      await t.write(`/${id}`, 'DELETE', undefined),
      409,
      'not_adopted',
    );
    const { credential } = await t.f.login(
      'cookie',
      'member',
      'password-member',
    );
    await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
    const gone = await t.f.json(
      `/api/v1/speakers/${id}`,
      'DELETE',
      undefined,
      credential,
    );
    assertEquals(gone.status, 204);
  } finally {
    await t.close();
  }
});

Deno.test('forget fences an in-flight adoption and advertisements during its durable write', async () => {
  const t = await fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    t.announce();
    const id = (await t.read())[0].id;
    await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
    const save = t.f.store.speakers.saveAdopted;
    const entered = Promise.withResolvers<void>();
    t.f.store.speakers.saveAdopted = async (row) => {
      entered.resolve();
      await held;
      await save(row);
    };
    const adopting = t.write(`/${id}/adopt`, 'POST', {});
    await entered.promise;
    const deleting = t.write(`/${id}`, 'DELETE', undefined);
    // GET is ordered after the DELETE reached core, without a timing sleep.
    for (let i = 0; (await t.read()).length; i++) {
      assert(i < 100, 'forget removes the runtime entry before awaiting disk');
    }
    t.announce();
    assertEquals(await t.read(), []);
    release();
    await error(await adopting, 404, 'not_found');
    const deleted = await deleting;
    assertEquals(deleted.status, 204, await deleted.text());
    t.announce();
    assertEquals((await t.read())[0].isAdopted, false);
    await t.persistence.drain();
    assertEquals(t.persistence.savedOutput(id), undefined);
    assertEquals(await t.f.store.playback.loadOutputs(), []);
  } finally {
    release();
    await t.close();
  }
});

Deno.test('forget defeats a late address lookup even when the same receiver is rediscovered', async () => {
  const t = await fixture();
  const reply = Promise.withResolvers<MdnsService>();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
    t.answer(reply.promise);
    const before = t.effects().lookups;
    const adding = t.write('', 'POST', {
      protocol: 'airplay',
      address: receiver.address,
      port: receiver.port,
    });
    for (let i = 0; t.effects().lookups === before; i++) {
      assert(i < 100, 'address lookup starts');
      await t.read();
    }
    const deleted = await t.write(`/${id}`, 'DELETE', undefined);
    assertEquals(deleted.status, 204, await deleted.text());
    t.announce();
    reply.resolve(receiver);
    await error(await adding, 404, 'not_found');
    assertEquals((await t.read())[0].isAdopted, false);
    await t.persistence.drain();
    assertEquals(await t.f.store.playback.loadOutputs(), []);
  } finally {
    reply.resolve(receiver);
    await t.close();
  }
});

Deno.test('speaker HTTP forget succeeds after publication and exposes its whole durable delete retry through health', async () => {
  const t = await fixture();
  const remove = t.f.store.speakers.deleteAdopted;
  try {
    t.announce();
    const id = (await t.read())[0].id;
    await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
    t.outputs.update(id, { selected: true });
    await t.persistence.drain();
    await t.f.store.speakers.saveCredential(id, 'password', 'opaque-password');
    await t.f.store.speakers.saveCredential(
      id,
      'pairing-key',
      'opaque-pairing',
    );
    let attempts = 0;
    t.f.store.speakers.deleteAdopted = () => {
      attempts++;
      return Promise.reject(new Error('private delete fault'));
    };
    // Decision 31: publication is command success; saving retries independently.
    const forgotten = await t.write(`/${id}`, 'DELETE', undefined);
    assertEquals(forgotten.status, 204, await forgotten.text());
    assertEquals(await t.read(), []);
    assertEquals(t.persistence.savedOutput(id), undefined);
    const health = await t.f.request('/_/health');
    assertEquals(health.status, 503);
    assertEquals(await health.json(), {
      ok: false,
      persistence: { pendingWrites: 1 },
    });
    assertEquals((await t.f.store.speakers.loadAdopted()).length, 1);
    assertEquals(
      await t.f.store.speakers.loadCredential(id, 'password'),
      'opaque-password',
    );
    assertEquals(
      await t.f.store.speakers.loadCredential(id, 'pairing-key'),
      'opaque-pairing',
    );
    assertEquals(attempts, 1);
    t.f.store.speakers.deleteAdopted = remove;
    await t.persistence.drain();
    assertEquals(await t.read(), []);
    assertEquals(t.persistence.savedOutput(id), undefined);
    assertEquals(await t.f.store.playback.loadOutputs(), []);
    assertEquals(await t.f.store.speakers.loadCredential(id, 'password'), null);
    assertEquals(
      await t.f.store.speakers.loadCredential(id, 'pairing-key'),
      null,
    );
    const recovered = await t.f.request('/_/health');
    assertEquals(recovered.status, 200);
    assertEquals(await recovered.json(), { ok: true });
  } finally {
    t.f.store.speakers.deleteAdopted = remove;
    await t.close();
  }
});

Deno.test('an address alias resolving after forget cannot re-adopt the forgotten receiver', async () => {
  const t = await fixture();
  const reply = Promise.withResolvers<MdnsService>();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
    t.answer(reply.promise);
    const before = t.effects().lookups;
    const adding = t.write('', 'POST', {
      protocol: 'airplay',
      address: 'alias.local',
    });
    for (let i = 0; t.effects().lookups === before; i++) {
      assert(i < 100, 'alias lookup starts');
      await t.read();
    }
    const deleted = await t.write(`/${id}`, 'DELETE', undefined);
    assertEquals(deleted.status, 204, await deleted.text());
    t.announce();
    reply.resolve(receiver);
    await error(await adding, 404, 'not_found');
    const rows = await t.read();
    assertEquals(rows.length, 1);
    assertEquals(rows[0].isAdopted, false);
    await t.persistence.drain();
    assertEquals(await t.f.store.playback.loadOutputs(), []);
  } finally {
    reply.resolve(receiver);
    await t.close();
  }
});

Deno.test('speaker HTTP ignore survives advertisements and reopen without saving configuration', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'speaker-ignore-' });
  const id = BigInt('0x001122334455').toString();
  try {
    const t = await fixture(dir);
    try {
      t.announce();
      const ignored = await t.speaker(
        await t.write(`/${id}/ignore`, 'POST', {}),
      );
      assertEquals(ignored.isIgnored, true);
      assertEquals(ignored.isAdopted, false);
      assertEquals(await t.read(), []);
      await error(
        await t.f.get(`/api/v1/speakers/${id}`, t.credential),
        404,
        'not_found',
      );
      t.announce({ ...receiver, address: '192.0.2.99' });
      assertEquals(await t.read(), []);
      const visible = await t.read('?includeIgnored=true');
      assertEquals(visible.length, 1);
      assertEquals(visible[0].isIgnored, true);
      assertEquals(visible[0].address, '192.0.2.99');
      const detail = await t.f.get(
        `/api/v1/speakers/${id}?includeIgnored=true`,
        t.credential,
      );
      assertEquals(detail.status, 200);
      assertEquals((await detail.json()).speaker, visible[0]);
      assertEquals(await t.read('?includeIgnored=false'), []);
      t.announce({
        ...receiver,
        address: '192.0.2.99',
        txt: { ...receiver.txt, pw: 'true' },
      });
      assertEquals(await t.read(), []);
      assertEquals((await t.read('?includeIgnored=true'))[0].isIgnored, true);
      const own = await fetch(
        `http://melofon.home:${t.f.extraPorts[0]}/api/outputs`,
      );
      assertEquals((await own.json()).outputs, []);
      assertEquals(await t.f.store.speakers.loadIgnored(), [id]);
      assertEquals(await t.f.store.playback.loadOutputs(), []);
      assertEquals(t.persistence.savedOutput(id), undefined);
      assertEquals(t.effects().starts, 0);
    } finally {
      await t.close();
    }
    const next = await fixture(dir);
    try {
      assertEquals(await next.read(), []);
      assertEquals(await next.read('?includeIgnored=true'), [{
        id,
        isIgnored: true,
        isAdopted: false,
        isDiscovered: false,
      }]);
      next.announce();
      assertEquals(await next.read(), []);
      assertEquals(
        (await next.read('?includeIgnored=true'))[0].isDiscovered,
        true,
      );
      const response = await next.write(`/${id}/ignore`, 'DELETE', undefined);
      assertEquals(response.status, 204, await response.text());
      const row = (await next.read())[0];
      assertEquals(row.id, id);
      assertEquals(row.address, receiver.address);
      assertEquals(row.isAdopted, false);
      assertEquals(row.isDiscovered, true);
      assertEquals(await next.f.store.speakers.loadIgnored(), []);
      assertEquals(await next.f.store.playback.loadOutputs(), []);
    } finally {
      await next.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('speaker ignore and undo enforce auth, Origin, input and selected/adopted conflicts', async () => {
  const t = await fixture();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    const path = `/api/v1/speakers/${id}/ignore`;
    for (const method of ['POST', 'DELETE']) {
      await error(await t.f.json(path, method, {}), 401, 'unauthenticated');
      await error(
        await t.f.json(path, method, {}, t.credential, 'http://other.home'),
        403,
        'origin',
      );
    }
    await error(await t.write('/missing/ignore', 'POST', {}), 404, 'not_found');
    await error(
      await t.write('/missing/ignore', 'DELETE', undefined),
      404,
      'not_found',
    );
    await error(
      await t.write(`/${id}/ignore`, 'POST', { selected: false }),
      400,
      'unknown_field',
    );
    await error(
      await t.f.get('/api/v1/speakers?includeIgnored=yes', t.credential),
      400,
      'invalid_field',
    );
    // Selection is active intent even with a paused/stopped engine.
    t.outputs.setEnabled([id]);
    await error(
      await t.write(`/${id}/ignore`, 'POST', {}),
      409,
      'speaker_in_use',
    );
    assertEquals(t.outputs.get(id)!.selected, true);
    t.outputs.setEnabled([]);
    await t.speaker(await t.write(`/${id}/adopt`, 'POST', {}));
    await error(
      await t.write(`/${id}/ignore`, 'POST', {}),
      409,
      'already_adopted',
    );
    assertEquals(await t.f.store.speakers.loadIgnored(), []);
    const forgotten = await t.write(`/${id}`, 'DELETE', undefined);
    assertEquals(forgotten.status, 204);
    t.announce();
    for (const mode of ['cookie', 'bearer'] as const) {
      const { credential } = await t.f.login(mode, 'member', 'password-member');
      await t.speaker(await t.f.json(path, 'POST', {}, credential));
      // A repeated ignore is idempotent, not a missing hidden row.
      await t.speaker(await t.f.json(path, 'POST', {}, credential));
      const undone = await t.f.json(path, 'DELETE', undefined, credential);
      assertEquals(undone.status, 204);
    }
  } finally {
    await t.close();
  }
});

Deno.test('ignored receivers cannot be selected through any OwnTone control and undo retains fresh observations only', async () => {
  const t = await fixture();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    await t.speaker(await t.write(`/${id}/ignore`, 'POST', {}));
    for (
      const [path, body] of [
        [`/api/outputs/set`, { outputs: [id] }],
        [`/api/outputs/${id}/toggle`, undefined],
        [`/api/outputs/${id}`, { selected: true }],
      ] as const
    ) {
      const response = await fetch(
        `http://melofon.home:${t.f.extraPorts[0]}${path}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
      );
      assertEquals(response.status, 400);
      await response.body?.cancel();
    }
    t.withdraw();
    assertEquals(await t.read('?includeIgnored=true'), [{
      id,
      isIgnored: true,
      isAdopted: false,
      isDiscovered: false,
    }]);
    const removed = await t.write(`/${id}/ignore`, 'DELETE', undefined);
    assertEquals(removed.status, 204);
    assertEquals(await t.read(), []);
    t.announce({ ...receiver, address: '192.0.2.80' });
    const row = (await t.read())[0];
    assertEquals(row.address, '192.0.2.80');
    assertEquals(row.isSelected, false);
    assertEquals(t.effects().starts, 0);
    assertEquals(await t.f.store.playback.loadOutputs(), []);
  } finally {
    await t.close();
  }
});

Deno.test('speaker ignore durability failures preserve the prior visible lifetime and permit retry', async () => {
  const t = await fixture();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    const save = t.f.store.speakers.saveIgnored;
    t.f.store.speakers.saveIgnored = () =>
      Promise.reject(new Error('private ignore fault'));
    const failure = await error(
      await t.write(`/${id}/ignore`, 'POST', {}),
      500,
      'persistence_failed',
    );
    assert(!JSON.stringify(failure).includes('private ignore fault'));
    assertEquals((await t.read()).length, 1);
    assertEquals(await t.f.store.speakers.loadIgnored(), []);
    t.f.store.speakers.saveIgnored = save;
    await t.speaker(await t.write(`/${id}/ignore`, 'POST', {}));
    const remove = t.f.store.speakers.deleteIgnored;
    t.f.store.speakers.deleteIgnored = () =>
      Promise.reject(new Error('private undo fault'));
    await error(
      await t.write(`/${id}/ignore`, 'DELETE', undefined),
      500,
      'persistence_failed',
    );
    assertEquals(await t.read(), []);
    assertEquals(await t.f.store.speakers.loadIgnored(), [id]);
    t.f.store.speakers.deleteIgnored = remove;
    assertEquals(
      (await t.write(`/${id}/ignore`, 'DELETE', undefined)).status,
      204,
    );
    assertEquals((await t.read()).length, 1);
  } finally {
    await t.close();
  }
});

Deno.test('pending ignore fences selection and adoption while undo and advertisements remain ordered', async () => {
  const t = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    const save = t.f.store.speakers.saveIgnored;
    t.f.store.speakers.saveIgnored = async (id) => {
      entered.resolve();
      await release.promise;
      await save(id);
    };
    const ignoring = t.write(`/${id}/ignore`, 'POST', {});
    await entered.promise;
    assertEquals(t.outputs.setEnabled([id]), false);
    assertEquals(t.outputs.toggle(id), null);
    assertEquals(t.outputs.update(id, { selected: true }), null);
    await error(await t.write(`/${id}/adopt`, 'POST', {}), 409, 'speaker_busy');
    t.announce({ ...receiver, address: '192.0.2.70' });
    const undoing = t.write(`/${id}/ignore`, 'DELETE', undefined);
    release.resolve();
    await t.speaker(await ignoring);
    assertEquals((await undoing).status, 204);
    assertEquals((await t.read())[0].address, '192.0.2.70');
    assertEquals(await t.f.store.speakers.loadIgnored(), []);
    assertEquals(await t.f.store.playback.loadOutputs(), []);
  } finally {
    release.resolve();
    await t.close();
  }
});

Deno.test('explicit adoption replaces ignore durably and an in-flight adoption cannot be ignored', async () => {
  const t = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    t.announce();
    const id = (await t.read())[0].id;
    await t.speaker(await t.write(`/${id}/ignore`, 'POST', {}));
    const save = t.f.store.speakers.saveAdopted;
    t.f.store.speakers.saveAdopted = async (row) => {
      entered.resolve();
      await release.promise;
      await save(row);
    };
    const adopting = t.write(`/${id}/adopt`, 'POST', {});
    await entered.promise;
    await error(
      await t.write(`/${id}/ignore`, 'POST', {}),
      409,
      'already_adopted',
    );
    release.resolve();
    assertEquals((await t.speaker(await adopting)).isAdopted, true);
    assertEquals((await t.read()).length, 1);
    assertEquals(await t.f.store.speakers.loadIgnored(), []);
    assertEquals((await t.f.store.speakers.loadAdopted()).length, 1);
  } finally {
    release.resolve();
    await t.close();
  }
});

Deno.test('ignore defeats older address and alias lookups but permits a subsequent explicit address adoption', async () => {
  for (const address of [receiver.address, 'alias.local']) {
    const t = await fixture();
    const reply = Promise.withResolvers<MdnsService>();
    try {
      t.announce();
      const id = (await t.read())[0].id;
      t.answer(reply.promise);
      const adding = t.write('', 'POST', { protocol: 'airplay', address });
      for (let i = 0; t.effects().lookups === 0; i++) {
        assert(i < 100, 'address lookup starts');
        await t.read();
      }
      await t.speaker(await t.write(`/${id}/ignore`, 'POST', {}));
      reply.resolve(receiver);
      await error(await adding, 404, 'not_found');
      assertEquals(await t.read(), []);
      assertEquals(await t.f.store.speakers.loadIgnored(), [id]);
      assertEquals(await t.f.store.playback.loadOutputs(), []);
      t.answer(receiver);
      const adopted = await t.speaker(
        await t.write('', 'POST', {
          protocol: 'airplay',
          address,
        }),
        201,
      );
      assertEquals(adopted.id, id);
      assertEquals(adopted.isAdopted, true);
      assertEquals(adopted.isSelected, false);
      assertEquals(await t.f.store.speakers.loadIgnored(), []);
      assertEquals((await t.read()).length, 1);
    } finally {
      reply.resolve(receiver);
      await t.close();
    }
  }
});
