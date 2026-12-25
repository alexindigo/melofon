import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  encodeSetting,
  parseSetting,
  parseSettingsSchema,
  SettingsValidationError,
} from '../src/settings-schema.ts';
import {
  createAdminHats,
  hatToggleBlocked,
} from '../web/src/client/admin-hats.ts';
import { createAdminLog } from '../web/src/client/admin-log.ts';
import {
  createAdminProposals,
  type Proposal,
  proposalKind,
  proposalLyrics,
} from '../web/src/client/admin-proposals.ts';
import {
  createAdminPlugins,
  pluginFields,
  pluginPatch,
} from '../web/src/client/admin-plugins.ts';
import {
  createAdminSettings,
  serverField,
} from '../web/src/client/admin-settings.ts';
import {
  conflictKeys,
  editSchemaDraft,
  schemaChanges,
  type SchemaField,
} from '../web/src/client/schema-settings.ts';
import type { SettingValue } from '../web/src/protocol/admin.ts';
import {
  addLibraryRoot,
  createAdminLibraries,
  libraryPathError,
  scanTarget,
} from '../web/src/client/admin-libraries.ts';
import {
  changedUserFields,
  createAdminUsers,
  lastAdminError,
  type UserFields,
} from '../web/src/client/admin-users.ts';
import type { ApiOptions } from '../web/src/client/api.ts';
import type { Invalidations } from '../web/src/client/events.ts';
import { createServerOverview } from '../web/src/client/server-overview.ts';
import {
  createSettingsRead,
  type SettingsPorts,
} from '../web/src/client/settings-resource.ts';
import { formatShellRoute, parseShellRoute } from '../web/src/client/shell.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type { Me, Server } from '../web/src/protocol/types.ts';

function fixture() {
  const account: Me = {
    id: 'me',
    username: 'alex',
    displayName: 'Alex',
    email: null,
    role: 'user',
    rights: [],
    lastLoginAtMs: null,
    auth: { kind: 'session' },
    session: null,
  };
  const server: Server = {
    api: { version: 1, features: [] },
    version: 'example',
    startedAtMs: 0,
    uptimeMs: 60_000,
    listens: [],
    hats: null,
    warnings: [],
  };
  const calls: { path: string; options?: ApiOptions }[] = [];
  const changed = new Set<(value: Invalidations) => void>();
  const reconnected = new Set<(bootChanged?: boolean) => void>();
  let generation = 0;
  const ports: SettingsPorts = {
    account: () => account,
    server: () => server,
    api: {
      get generation() {
        return generation;
      },
      advanceGeneration: () => ++generation,
      request<T>(path: string, options?: ApiOptions) {
        calls.push({ path, options });
        const data = path === '/server' ? { server } : {};
        return Promise.resolve({
          data: data as T,
          url: path,
          headers: new Headers(),
        });
      },
    },
    events: {
      onChanged(listener) {
        changed.add(listener);
        return () => changed.delete(listener);
      },
      onReconnect(listener) {
        reconnected.add(listener);
        return () => reconnected.delete(listener);
      },
    },
  };
  return { account, server, ports, calls, changed, reconnected };
}

Deno.test('Web proposals require the feature and proposals right, with a legacy plugins fallback', async () => {
  const { account, server, ports, calls } = fixture();
  const admin = createAdminProposals(ports);
  const proposal: Proposal = {
    id: 'original',
    entityId: 'track',
    entityType: 'song',
    kind: 'lyrics',
    state: 'open',
    source: 'fixture',
    confidence: 'strong',
    libraryId: null,
    origin: 'local',
    imageHash: 'fixture',
    imageExt: 'lyrics',
    imageUrl: null,
    foundAtMs: 1,
    decidedAtMs: null,
    publication: null,
    details: {
      lyrics: {
        entries: [null, { language: 'eng', lines: [{ text: 'Second' }] }],
      },
    },
  };
  account.role = 'admin';
  account.rights.push('admin.proposals');
  await assertRejects(() => admin.decide(proposal, 'accept', [1]), ApiError);
  assertEquals(calls, []);
  account.rights.length = 0;
  server.api.features.push('proposals');
  const list = admin.list(0, true);
  await list.refresh();
  assert(list.state.error instanceof ApiError);
  assertEquals(calls, []);
  list.dispose();
  account.rights.push('admin.proposals');
  const receipt = { ...proposal, id: 'selection' };
  ports.api.request = <T>(path: string, options?: ApiOptions) => {
    calls.push({ path, options });
    return Promise.resolve({
      data: { proposal: receipt } as T,
      url: path,
      headers: new Headers(),
    });
  };
  assertEquals(
    proposalLyrics(proposal).map(({ index, text }) => [index, text]),
    [[0, ''], [1, 'Second']],
  );
  assertEquals(
    proposalKind({ entityType: 'artist', kind: 'cover' }),
    'Artist photo',
  );
  assertEquals((await admin.decide(proposal, 'accept', [1])).id, 'selection');
  assertEquals(calls[0].path, '/admin/proposals/original/accept');
  assertEquals(calls[0].options?.body, { lyricsEntries: [1] });
  account.rights.splice(0, 1, 'admin.plugins');
  receipt.publication = {
    state: 'pending',
    attempts: 0,
    updatedAtMs: 1,
    error: null,
  };
  assertEquals((await admin.decide(proposal, 'accept', [1])).publication, null);
  server.api.features.push('proposal-publication-status');
  assertEquals(
    (await admin.decide(proposal, 'accept', [1])).publication,
    receipt.publication,
  );
});

for (const prefix of ['', '/music']) {
  Deno.test(`Web proposals resolve previews from all response shapes at ${prefix}/`, async () => {
    const { account, server, ports } = fixture();
    account.rights.push('admin.plugins');
    server.api.features.push('proposals');
    const cover = {
      id: 'cover id',
      entityId: 'album',
      entityType: 'album',
      kind: 'cover',
      state: 'open',
      source: 'fixture',
      confidence: null,
      libraryId: null,
      origin: 'https://source.invalid/art',
      imageHash: 'fixture',
      imageExt: 'jpg',
      foundAtMs: 1,
      decidedAtMs: null,
      details: {},
    } as const;
    const base = `http://melofon.home${prefix}/api/v1`;
    const resource = '/admin/proposals/cover%20id';
    const expected = `${base}${resource}/image`;
    ports.api.request = <T>(path: string) => {
      const data = path.includes('?')
        ? {
          proposals: [
            { ...cover, imageUrl: 'proposals/cover%20id/image' },
            { ...cover, imageUrl: null },
            cover, // Older servers omit the field.
            { ...cover, imageUrl: 'https://other.invalid/image' },
            { ...cover, imageUrl: 'blob:http://melofon.home/image' },
            { ...cover, imageUrl: 'http://user@melofon.home/image' },
            { ...cover, imageUrl: 'http://[' },
            { ...cover, imageUrl: '' },
            {
              ...cover,
              kind: 'fields',
              imageUrl: 'proposals/cover%20id/image',
            },
          ],
          total: 9,
          offset: 0,
          limit: 50,
        }
        : {
          proposal: {
            ...cover,
            imageUrl: path === resource
              ? 'cover%20id/image'
              : '../cover%20id/image',
          },
        };
      return Promise.resolve({
        data: data as T,
        url: `${base}${path}`,
        headers: new Headers(),
      });
    };
    const admin = createAdminProposals(ports);
    const list = admin.list(0, true);
    const detail = admin.detail(cover.id);
    try {
      await list.refresh();
      await detail.refresh();
      assertEquals(list.state.data?.total, 9);
      assertEquals(list.state.data?.proposals.map((item) => item.imageUrl), [
        expected,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ]);
      assertEquals(detail.state.data?.imageUrl, expected);
      for (const decision of ['accept', 'reject'] as const) {
        assertEquals(
          (await admin.decide(
            { ...cover, imageUrl: null, publication: null },
            decision,
          )).imageUrl,
          expected,
        );
      }
    } finally {
      list.dispose();
      detail.dispose();
    }
  });
}

Deno.test('Web hats protect the UI and its API; the exact admin right gates writes', async () => {
  const { account, ports, calls } = fixture();
  const admin = createAdminHats(ports);
  const hat = {
    name: 'ui',
    state: 'active' as const,
    isActive: true,
    isSetup: false,
    isPendingRestart: false,
    errors: [],
    mounts: [],
    ports: { claimed: [], actual: [] },
    settings: [],
  };
  await assertRejects(admin.rescan, ApiError);
  account.rights.push('admin.hats');
  for (const name of ['ui', 'melofon']) {
    assertEquals(
      hatToggleBlocked({ ...hat, name }, false),
      'Required by this WebUI.',
    );
    await assertRejects(
      () => admin.setActive({ ...hat, name }, false),
      ApiError,
    );
  }
  assertEquals(calls, []);
  await admin.setActive({ ...hat, name: 'owntone' }, false);
  assertEquals(calls[0].path, '/admin/hats/owntone/active');
  assertEquals(calls[0].options?.body, { isActive: false });
});

Deno.test('Web log drains pages, fences superseded reads, resumes the cursor after clear, and disposes its timer', async () => {
  const { account, ports, calls, reconnected } = fixture();
  let tick: (() => void) | undefined;
  const admin = createAdminLog({
    ...ports,
    baseUri: 'http://melofon.home/music/',
    clock: {
      after(_ms, callback) {
        tick = callback;
        return () => tick = undefined;
      },
    },
  });
  assertThrows(admin.downloadUrl, ApiError);
  account.rights.push('admin.log');
  assertEquals(
    admin.downloadUrl(),
    'http://melofon.home/music/api/v1/admin/log/text',
  );
  const responses: PromiseWithResolvers<unknown>[] = [];
  ports.api.request = async <T>(path: string, options?: ApiOptions) => {
    calls.push({ path, options });
    const reply = Promise.withResolvers<unknown>();
    responses.push(reply);
    return {
      data: await reply.promise as T,
      url: path,
      headers: new Headers(),
    };
  };
  async function reply(index: number, data: unknown) {
    responses[index].resolve(data);
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }
  const tail = admin.tail();
  await reply(0, { records: [{ sequence: 41 }], next: 41 });
  assertEquals(calls[1].path, '/admin/log?after=41');
  await reply(1, { records: [{ sequence: 45 }], next: null });
  assertEquals(tail.state.data?.map(({ sequence }) => sequence), [41, 45]);
  tick!();
  assertEquals(calls[2].path, '/admin/log?after=45');
  assertThrows(
    () => tail.setFilter({ level: 'warn', component: 'a,b' }),
    ApiError,
  );
  tail.setFilter({ level: 'warn', component: ' server ' });
  assert(calls[2].options?.signal?.aborted);
  assertEquals(calls[3].path, '/admin/log?after=0&level=warn&component=server');
  await reply(2, { records: [{ sequence: 46 }], next: null });
  assertEquals(tail.state.data, null);
  await reply(3, { records: [{ sequence: 45 }], next: null });
  const clear = tail.clear();
  assertEquals(calls[4].options?.method, 'DELETE');
  assertEquals(tick, undefined);
  responses[4].resolve(undefined);
  await clear;
  assertEquals(tail.state.data, []);
  assertEquals(
    calls[5].path,
    '/admin/log?after=45&level=warn&component=server',
  );
  await reply(5, { records: [{ sequence: 48 }], next: null });
  assertEquals(tail.state.data?.map(({ sequence }) => sequence), [48]);
  for (const listener of reconnected) listener(false);
  assertEquals(
    calls[6].path,
    '/admin/log?after=48&level=warn&component=server',
  );
  assertEquals(tail.state.data?.map(({ sequence }) => sequence), [48]);
  for (const listener of reconnected) listener(true);
  assert(calls[6].options?.signal?.aborted);
  assertEquals(calls[7].path, '/admin/log?after=0&level=warn&component=server');
  assertEquals(tail.state.data, null);
  await reply(7, { records: [{ sequence: 1 }], next: null });
  await reply(6, { records: [{ sequence: 49 }], next: null });
  assertEquals(tail.state.data?.map(({ sequence }) => sequence), [1]);
  assert(tick);
  tail.dispose();
  assertEquals(tick, undefined);
  assertEquals(reconnected.size, 0);
});

Deno.test('Web schema draft parses one item per line', () => {
  const cases = [
    ['string', 'keep me\nnew', ['keep me', 'new']],
    ['string', '', []],
    ['integer', ' 1 \n 2 ', [1, 2]],
    ['boolean', ' true \n false ', [true, false]],
  ] as const;
  for (const [type, text, expected] of cases) {
    const field: SchemaField = {
      key: 'array',
      schema: { type: 'array', items: { type } },
      value: null,
      revision: 1,
    };
    const draft = editSchemaDraft(new Map(), field, { text });
    assertEquals(schemaChanges([field], draft).changes[0]?.value, [
      ...expected,
    ]);
  }
});

Deno.test('Web schema draft accepts exactly the tested typed storage values', async (t) => {
  const cases: {
    name: string;
    schema: unknown;
    valid: readonly (readonly [SettingValue, string?])[];
    invalid: readonly (readonly [SettingValue, string?])[];
  }[] = [
    {
      name: 'integer bounds and type',
      schema: { type: 'integer', minimum: 1, maximum: 5 },
      valid: [[1, '1'], [5, ' 5e0 ']],
      invalid: [[0, '0'], [6, '6'], [1.5, '1.5'], ['5'], [true]],
    },
    {
      name: 'safe integers',
      schema: { type: 'integer' },
      valid: [[Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)]],
      invalid: [[2 ** 53, '9007199254740992']],
    },
    {
      name: 'finite decimals',
      schema: { type: 'number', minimum: -0.5, maximum: 1.5 },
      valid: [[-0.5, '-.5'], [1.5, '1.5']],
      invalid: [[-0.51, '-.51'], [1.51, '1.51'], [Infinity, '1e400'], [NaN]],
    },
    {
      name: 'Unicode length and non-anchored pattern',
      schema: { type: 'string', minLength: 2, maxLength: 3, pattern: '🎵' },
      valid: [['x🎵y', 'x🎵y']],
      invalid: [['🎵', '🎵'], ['xx🎵y', 'xx🎵y'], ['abc', 'abc'], [3]],
    },
    {
      name: 'scalar enum',
      schema: { type: 'string', enum: ['am', 'fm'] },
      valid: [['fm', 'fm']],
      invalid: [['sw', 'sw']],
    },
    {
      name: 'array enum compared by value',
      schema: { type: 'array', items: { type: 'boolean' }, enum: [[true]] },
      valid: [[[true], 'true']],
      invalid: [[[false], 'false'], [
        [[true], false] as unknown as SettingValue,
      ]],
    },
    {
      name: 'constraints apply to each array item',
      schema: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: 3, pattern: 'y' },
      },
      valid: [[['y', 'xy'], 'y\nxy']],
      invalid: [[['y', 'no'], 'y\nno'], [['y', 'yyyy'], 'y\nyyyy'], [true]],
    },
    {
      name: 'legacy comma-separated string storage',
      schema: { type: 'array', items: { type: 'string' } },
      valid: [[[], ''], [['', ''], '\n'], [['a b'], 'a b']],
      invalid: [[['a,b'], 'a,b'], [[' a', 'b'], ' a\nb'], [['   '], '   '], [
        [''],
      ]],
    },
    {
      name: 'legacy boolean storage is not the typed input',
      schema: { type: 'boolean', storage: 'onOff' },
      valid: [[true, 'true'], [false, 'false']],
      invalid: [['on', 'on'], [0]],
    },
    {
      name: 'legacy boolean item encoding does not roundtrip',
      schema: { type: 'array', items: { type: 'boolean', storage: 'onOff' } },
      valid: [[[], '']],
      invalid: [[[true], 'true']],
    },
    {
      name: 'legacy clamping does not accept invalid typed numbers',
      schema: {
        type: 'array',
        storage: 'clampedNumberList',
        items: { type: 'number', minimum: 0, maximum: 1 },
        default: [0.5],
      },
      valid: [[[], ''], [[0, 1], '0\n1']],
      invalid: [[[1.01], '1.01'], [[-0.01], '-0.01']],
    },
  ];
  for (const { name, schema, valid, invalid } of cases) {
    await t.step(name, () => {
      const declared = parseSettingsSchema(schema);
      const { storage: _storage, ...published } = declared;
      const field: SchemaField = {
        key: 'setting',
        schema: published,
        value: null,
        revision: 2,
      };
      const check = (value: SettingValue, text?: string) =>
        schemaChanges(
          [field],
          editSchemaDraft(
            new Map(),
            field,
            text === undefined ? { value } : { text },
          ),
        );
      const expectValid = (value: SettingValue, text?: string) => {
        const { changes, errors } = check(value, text);
        assertEquals(errors.size, 0);
        assertEquals(changes, [{ key: field.key, value, revision: 2 }]);
      };
      const expectInvalid = (value: SettingValue, text?: string) => {
        const { changes, errors } = check(value, text);
        assertEquals(
          changes,
          [],
          `invalid ${text === undefined ? 'typed' : 'text'} input`,
        );
        assert(errors.get(field.key));
      };
      for (const [value, text] of valid) {
        assertEquals(
          parseSetting(declared, encodeSetting(declared, value)),
          value,
        );
        expectValid(value);
        if (text !== undefined) expectValid(value, text);
      }
      for (const [value, text] of invalid) {
        assertThrows(
          () => encodeSetting(declared, value),
          SettingsValidationError,
        );
        expectInvalid(value);
        if (text !== undefined) expectInvalid(value, text);
      }
      expectValid(null);
    });
  }
});

Deno.test('Web schema draft pins the original revision and distinguishes no change from explicit null reset', () => {
  const field: SchemaField = {
    key: 'test.count',
    schema: { type: 'integer', default: 5 },
    value: 5,
    source: 'stored',
    revision: 6,
  };
  const draft = editSchemaDraft(new Map(), field, { text: '7' });
  const current = { ...field, value: 8, revision: 9 };
  const next = editSchemaDraft(draft, current, { text: '8' });
  assertEquals(schemaChanges([current], next).changes, [{
    key: field.key,
    value: 8,
    revision: 6,
  }]);
  assertEquals(editSchemaDraft(new Map(), field, { text: '5' }).size, 0);
  assertEquals(
    schemaChanges([field], editSchemaDraft(new Map(), field, { value: null }))
      .changes,
    [
      { key: field.key, value: null, revision: 6 },
    ],
  );
  assertEquals(
    schemaChanges([field], editSchemaDraft(new Map(), field, { text: '7.25' }))
      .errors.get(field.key),
    'Enter a safe integer.',
  );
  assertEquals(
    conflictKeys(
      new ApiError(409, {
        code: 'revision_conflict',
        details: { revisions: { 'test.count': 9 } },
      }),
    ),
    [field.key],
  );
});

Deno.test('Web schema secret is never an applied value; only an explicit replacement or reset writes it', () => {
  const field = serverField({
    key: 'test.token',
    owner: 'core',
    category: 'test',
    schema: { type: 'string', writeOnly: true, default: 'bad' },
    value: 'bad',
    default: 'bad',
    revision: 2,
    source: 'stored',
    isInvalid: false,
    isWriteOnly: true,
    isSet: true,
  });
  assertEquals(field.value, null);
  assertEquals(field.schema.default, undefined);
  assertEquals(field.secret, { isSet: true });
  const changed = editSchemaDraft(new Map(), field, { text: 'replacement' });
  assertEquals(schemaChanges([field], changed).changes, [{
    key: 'test.token',
    value: 'replacement',
    revision: 2,
  }]);
  assertEquals(editSchemaDraft(changed, field, { text: '' }).size, 0);
  const reset = editSchemaDraft(changed, field, { value: null });
  assertEquals(schemaChanges([field], reset).changes, [{
    key: 'test.token',
    value: null,
    revision: 2,
  }]);
});

Deno.test('Web plugin checklist cannot add arbitrary hosts; revisions keep control and schema names separate', async () => {
  const plugin = {
    id: 'metadata',
    name: 'Metadata',
    version: null,
    origin: 'override',
    state: 'ready',
    error: null,
    isEnabled: true,
    hosts: ['narrow.images.test'],
    network: {
      approvedHosts: ['narrow.images.test'],
      requestedHosts: [{
        host: '*.images.test',
        reason: 'Artwork',
        ratePerMinute: 20,
      }],
    },
    settings: {
      schema: {
        properties: {
          enabled: { type: 'integer' },
          token: { type: 'string', writeOnly: true },
        },
      },
      values: { enabled: 3, token: { isSet: true } },
      revisions: { 'plugin.enabled': 8, hosts: 7, enabled: 5, token: 3 },
    },
  } as const;
  const copy = structuredClone(plugin) as unknown as Parameters<
    typeof pluginFields
  >[0];
  const fields = pluginFields(copy);
  assertEquals(fields[1].choices?.map((option) => option.value), [
    '*.images.test',
  ]);
  assertEquals(fields[1].value, ['narrow.images.test']);
  assertEquals(fields[3].secret, { isSet: true });
  assertEquals(fields[3].value, null);
  assertThrows(() =>
    pluginPatch(copy, [{
      key: fields[1].key,
      value: ['extra.test'],
      revision: 7,
    }])
  );
  const patch = [
    { key: fields[0].key, value: false, revision: fields[0].revision },
    { key: fields[1].key, value: [], revision: fields[1].revision },
    { key: fields[2].key, value: 4, revision: fields[2].revision },
  ];
  const { ports, account, calls } = fixture();
  const plugins = createAdminPlugins(ports);
  const settings = createAdminSettings(ports);
  await assertRejects(() => plugins.save(copy, patch), ApiError);
  await assertRejects(() => settings.save([]), ApiError);
  assertEquals(calls, []);
  account.rights = ['admin.plugins', 'admin.settings'];
  await plugins.save(copy, patch);
  await settings.save([{ key: 'test.count', value: 2, revision: 7 }]);
  assertEquals(calls.map(({ path, options }) => [path, options?.body]), [
    ['/admin/plugins/metadata', {
      isEnabled: false,
      hosts: [],
      settings: { enabled: 4 },
      revisions: { 'plugin.enabled': 8, hosts: 7, enabled: 5 },
    }],
    ['/admin/settings', {
      changes: [{ key: 'test.count', value: 2, revision: 7 }],
    }],
  ]);
});

Deno.test('Web admin: exact rights, not role or permission prefix, and delete feature/confirmation', async () => {
  const { account, server, ports, calls } = fixture();
  const users = createAdminUsers(ports);
  const libraries = createAdminLibraries(ports);
  account.role = 'admin';
  account.rights = ['admin', 'admin.users.read'];
  await assertRejects(() => users.update('other', { role: 'admin' }), ApiError);
  await assertRejects(() => libraries.remove('library'), ApiError);
  await assertRejects(() => libraries.startScan('quick'), ApiError);
  const overview = createServerOverview(ports)();
  await overview.refresh();
  assert(overview.state.error instanceof ApiError);
  assertEquals(calls.length, 0);
  account.role = 'user';
  account.rights = ['admin.users', 'admin.serverDiagnostics'];
  await overview.refresh();
  assertEquals(overview.state.data?.server, server);
  overview.dispose();
  assertEquals(calls.map((call) => call.path), ['/server', '/statistics']);
  await assertRejects(
    () => users.remove('other', 'Reader', 'Reader'),
    ApiError,
  );
  server.api.features = ['admin-users-delete'];
  await assertRejects(
    () => users.remove('other', 'Reader', 'reader'),
    ApiError,
  );
  await assertRejects(() => users.remove('me', 'alex', 'alex'), ApiError);
  await users.remove('other', 'Reader', 'Reader');
  assertEquals(calls.slice(2), [{
    path: '/admin/users/other',
    options: { method: 'DELETE', priority: 'interactive' },
  }]);
});

Deno.test('Web admin: opaque routes, field patches, password and scan mutation payloads', async () => {
  const { account, ports, calls } = fixture();
  account.rights = ['admin.users', 'admin.scans', 'admin.libraries'];
  const id = 'safe/div?name#suffix';
  const route = { section: 'settings', view: 'users', id } as const;
  const encoded = encodeURIComponent(id);
  assertEquals(parseShellRoute(formatShellRoute(route)), route);
  assertEquals(parseShellRoute('#/settings'), { section: 'settings' });
  assertEquals(parseShellRoute('#/settings/users/%'), { section: 'not-found' });
  const fields: UserFields = {
    username: 'reader',
    displayName: 'Read',
    email: 'reader@example.test',
    role: 'user',
  };
  const users = createAdminUsers(ports);
  const libraries = createAdminLibraries(ports);
  await users.add({ ...fields, password: ' initial password ' });
  await users.update(
    id,
    changedUserFields(fields, { ...fields, email: null, role: 'admin' }),
  );
  await users.resetPassword(id, ' new password ');
  await users.revokeSessions(id);
  await addLibraryRoot(ports.api, { name: 'Fixture', path: '/music' });
  await libraries.update(id, { name: 'Renamed' });
  await libraries.remove(id);
  await libraries.startScan('quick', scanTarget('all', '', ''));
  await libraries.startScan('full', scanTarget('library', id, 'unused'));
  await libraries.startScan('full', scanTarget('folder', id, 'nested/folder'));
  assertThrows(() => scanTarget('folder', '', ''));
  assertEquals(
    calls.map(({ path, options }) => [path, options?.method, options?.body]),
    [
      ['/admin/users', 'POST', { ...fields, password: ' initial password ' }],
      [`/admin/users/${encoded}`, 'PATCH', { email: null, role: 'admin' }],
      [`/admin/users/${encoded}/password`, 'PUT', { new: ' new password ' }],
      [`/admin/users/${encoded}/sessions`, 'DELETE', undefined],
      ['/admin/libraries', 'POST', { name: 'Fixture', path: '/music' }],
      [`/admin/libraries/${encoded}`, 'PATCH', { name: 'Renamed' }],
      [`/admin/libraries/${encoded}`, 'DELETE', undefined],
      ['/admin/scans', 'POST', { mode: 'quick' }],
      ['/admin/scans', 'POST', { mode: 'full', libraries: [id] }],
      ['/admin/scans', 'POST', {
        mode: 'full',
        folder: { libraryId: id, path: 'nested/folder' },
      }],
    ],
  );
  assertEquals(
    libraryPathError(new ApiError(400, { code: 'path_outside_library' })),
    'Enter a relative folder path inside the library.',
  );
  assertEquals(
    libraryPathError(new ApiError(400, { code: 'path_not_found' })),
    'That folder does not exist on the server.',
  );
  assertEquals(
    libraryPathError(new ApiError(403, { code: 'constructor' })),
    undefined,
  );
  assert(
    lastAdminError(new ApiError(409, { code: 'last_admin' }))?.includes(
      'At least one administrator must remain',
    ),
  );
});

Deno.test('Web settings read coalesces invalidations, re-reads on reconnect, and fences disposed and stale sessions', async () => {
  const { ports, changed, reconnected } = fixture();
  const requests: {
    reply: PromiseWithResolvers<number>;
    signal: AbortSignal;
  }[] = [];
  const read = createSettingsRead(ports, (signal) => {
    const reply = Promise.withResolvers<number>();
    requests.push({ reply, signal });
    return reply.promise;
  }, (changes) => !!changes.scans);
  await Promise.resolve();
  assertEquals(requests.length, 1);
  const event = { scans: { ids: '*' as const, aspects: [] } };
  for (const listener of changed) {
    listener(event);
    listener(event);
  }
  requests[0].reply.resolve(1);
  await Promise.resolve();
  assertEquals(requests.length, 2);
  assertEquals(read.state.data, 1);
  requests[1].reply.resolve(2);
  await Promise.resolve();
  await Promise.resolve();
  for (const listener of reconnected) listener();
  await Promise.resolve();
  assertEquals(requests.length, 3);
  ports.api.advanceGeneration();
  requests[2].reply.resolve(3);
  await Promise.resolve();
  assertEquals(read.state.data, 2);
  await read.refresh();
  assertEquals(requests.length, 3);
  read.dispose();
  assertEquals(read.state.data, null);
  assert(requests[2].signal.aborted);
  assertEquals([changed.size, reconnected.size], [0, 0]);
});
