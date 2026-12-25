import { assertEquals } from '@std/assert';
import {
  pluginChangeInput,
  pluginDetailPayload,
  scanProblemsPayload,
  serverPayload,
  settingPayload,
} from '../layers/melofon/admin-payloads.ts';
import {
  pairingPayload,
  speakerRegistrationInput,
} from '../layers/melofon/speakers.ts';
import type { PluginDetail } from '../layers/melofon/types.ts';

Deno.test('native settings keep false values and redact write-only values', () => {
  const setting = {
    key: 'test.flag',
    owner: 'core',
    category: 'test',
    schema: { type: 'boolean' as const },
    source: 'default' as const,
    revision: 0,
  };
  assertEquals(settingPayload({ ...setting, writeOnly: false, value: false }), {
    ...setting,
    default: null,
    value: false,
    isWriteOnly: false,
    isInvalid: false,
    isSet: false,
  });
  assertEquals(
    settingPayload({
      ...setting,
      writeOnly: true,
      default: 'hidden default',
      value: 'hidden stored value',
      isSet: true,
    }),
    {
      ...setting,
      default: null,
      value: null,
      isWriteOnly: true,
      isInvalid: false,
      isSet: true,
    },
  );
});

Deno.test('native diagnostics names leave messages and paging unchanged', () => {
  assertEquals(
    scanProblemsPayload({
      offset: 0,
      limit: 1,
      total: 2,
      truncated: true,
      problems: [{
        runId: 'r',
        libraryId: 'l',
        path: '/music',
        kind: 'root_unavailable',
        message: 'Offline',
      }],
    }),
    {
      offset: 0,
      limit: 1,
      total: 2,
      isTruncated: true,
      problems: [{
        runId: 'r',
        libraryId: 'l',
        path: '/music',
        kind: 'rootUnavailable',
        message: 'Offline',
      }],
    },
  );
  const { api, ...server } = serverPayload({
    version: 'test',
    startedAt: '2026-01-01T00:00:00.000Z',
    uptimeMs: 7,
    hats: { active: ['melofon'], failed: [], restartRequired: false },
    warnings: [{ code: 'no_library', message: 'Add music' }],
  });
  assertEquals(api.version, 1);
  assertEquals(server, {
    version: 'test',
    startedAtMs: 1767225600000,
    uptimeMs: 7,
    listens: null,
    hats: { active: ['melofon'], failed: [], isRestartRequired: false },
    warnings: [{ code: 'noLibrary', message: 'Add music' }],
  });
});

Deno.test('native plugin enabled flag does not rename plugin-defined settings', () => {
  const plugin: Omit<PluginDetail, 'enabled'> = {
    id: 'test',
    name: 'Test',
    origin: 'builtin',
    state: 'disabled',
    discovery: 'startup',
    capabilities: [],
    hosts: [],
    network: { requestedHosts: [{ host: 'fixture.test' }], approvedHosts: [] },
    settingKeys: [],
    settings: {
      schema: { type: 'object', properties: {} },
      values: { enabled: true },
      revisions: {},
    },
  };
  assertEquals(pluginDetailPayload({ ...plugin, enabled: false }), {
    ...plugin,
    version: null,
    error: null,
    network: {
      requestedHosts: [{
        host: 'fixture.test',
        reason: null,
        ratePerMinute: null,
      }],
      approvedHosts: [],
    },
    isEnabled: false,
  });
  assertEquals(pluginChangeInput({}), {});
  assertEquals(
    pluginChangeInput({ isEnabled: null, settings: { enabled: false } }),
    {
      enabled: null,
      settings: { enabled: false },
    },
  );
});

Deno.test('native speaker registration and pairing use one wire spelling', () => {
  assertEquals(
    speakerRegistrationInput({ protocol: 'airplay', address: 'kitchen.home' }),
    {
      protocol: 'AirPlay',
      address: 'kitchen.home',
    },
  );
  assertEquals(pairingPayload({ state: 'awaiting_pin', saved: false }), {
    state: 'awaitingPin',
    isSaved: false,
    error: null,
  });
});
