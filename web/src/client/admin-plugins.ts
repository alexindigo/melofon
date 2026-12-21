import type { Page } from '../protocol/types.ts';
import type {
  SchemaField,
  SettingChange,
  SettingSchema,
  SettingValue,
} from './schema-settings.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

interface PluginHost {
  host: string;
  reason: string | null;
  ratePerMinute: number | null;
}

interface Plugin {
  id: string;
  name: string;
  version: string | null;
  origin: 'builtin' | 'override';
  state:
    | 'discovered'
    | 'disabled'
    | 'starting'
    | 'ready'
    | 'failed'
    | 'stopping';
  error: string | null;
  network: { requestedHosts: PluginHost[]; approvedHosts: string[] };
}

interface PluginDetail extends Plugin {
  isEnabled: boolean;
  hosts: string[];
  settings: {
    schema: { properties: Record<string, SettingSchema> };
    values: Record<string, SettingValue | { isSet: boolean }>;
    revisions: Record<string, number>;
  };
}

// Form IDs are independent of wire names, which can collide with control names.
const enabled = 'configuration.enabled';
const hosts = 'configuration.hosts';

function controlRevision(plugin: PluginDetail, key: 'enabled' | 'hosts') {
  return Object.hasOwn(plugin.settings.schema.properties, key)
    ? `plugin.${key}`
    : key;
}

function hostDescription(host: PluginHost): string | undefined {
  return [
    host.reason,
    host.ratePerMinute === null
      ? null
      : `${host.ratePerMinute} requests/minute`,
  ]
    .filter(Boolean).join(' / ') || undefined;
}

export function pluginFields(plugin: PluginDetail): SchemaField[] {
  const { revisions, schema, values } = plugin.settings;
  const requested = plugin.network.requestedHosts;
  return [
    {
      key: enabled,
      schema: { type: 'boolean', title: 'Plugin enabled' },
      value: plugin.isEnabled,
      revision: revisions[controlRevision(plugin, 'enabled')],
      canReset: false,
    },
    ...(requested.length
      ? [{
        key: hosts,
        schema: {
          type: 'array',
          title: 'Network access',
          items: { type: 'string' },
        } as const,
        value: plugin.network.approvedHosts,
        revision: revisions[controlRevision(plugin, 'hosts')],
        choices: requested.map((entry) => ({
          value: entry.host,
          description: hostDescription(entry),
        })),
        canReset: false,
      }]
      : []),
    ...Object.entries(schema.properties).map(([name, schema]) => {
      const value = values[name];
      return {
        key: `settings.${name}`,
        schema: schema.writeOnly ? { ...schema, default: undefined } : schema,
        value: schema.writeOnly ? null : value as SettingValue,
        revision: revisions[name],
        secret: schema.writeOnly
          ? {
            isSet: value !== null && typeof value === 'object' &&
              !Array.isArray(value) && value.isSet === true,
          }
          : undefined,
      };
    }),
  ];
}

export function pluginPatch(
  plugin: PluginDetail,
  changes: readonly SettingChange[],
) {
  const settings: [string, SettingValue][] = [];
  const revisions: [string, number][] = [];
  const controls: { isEnabled?: boolean; hosts?: string[] } = {};
  for (const { key, value, revision } of changes) {
    if (key === enabled && typeof value === 'boolean') {
      controls.isEnabled = value;
      revisions.push([controlRevision(plugin, 'enabled'), revision]);
    } else if (key === hosts && Array.isArray(value)) {
      // Retain an existing narrow approval, but never grant a new host beyond the manifest checklist.
      const allowed = new Set([
        ...plugin.network.requestedHosts.map((host) => host.host),
        ...plugin.network.approvedHosts,
      ]);
      if (
        !value.every((host): host is string =>
          typeof host === 'string' && allowed.has(host)
        )
      ) {
        throw new Error('Only hosts requested by this plugin can be approved.');
      }
      controls.hosts = value;
      revisions.push([controlRevision(plugin, 'hosts'), revision]);
    } else if (
      key.startsWith('settings.') &&
      Object.hasOwn(plugin.settings.schema.properties, key.slice(9))
    ) {
      settings.push([key.slice(9), value]);
      revisions.push([key.slice(9), revision]);
    } else {
      throw new Error('Unknown plugin setting.');
    }
  }
  return {
    ...controls,
    ...(settings.length ? { settings: Object.fromEntries(settings) } : {}),
    revisions: Object.fromEntries(revisions),
  };
}

export function createAdminPlugins(ports: SettingsPorts) {
  const right = 'admin.plugins';
  const root = '/admin/plugins';
  const path = (id: string) => `${root}/${encodeURIComponent(id)}`;
  function list() {
    return createSettingsRead(ports, async function read(signal) {
      const { plugins } = await adminRequest<Page & { plugins: Plugin[] }>(
        ports,
        right,
        root,
        { signal },
      );
      return plugins;
    }, (changes) => !!changes.plugins);
  }
  function detail(id: string) {
    return createSettingsRead(ports, async function read(signal) {
      const { plugin } = await adminRequest<{ plugin: PluginDetail }>(
        ports,
        right,
        path(id),
        { signal },
      );
      return plugin;
    }, (changes) => {
      const ids = changes.plugins?.ids;
      return !!changes.settings || ids === '*' || !!ids?.includes(id);
    });
  }
  function save(plugin: PluginDetail, changes: readonly SettingChange[]) {
    return adminRequest<{ plugin: PluginDetail }>(
      ports,
      right,
      path(plugin.id),
      {
        method: 'PATCH',
        body: pluginPatch(plugin, changes),
        priority: 'interactive',
      },
    );
  }
  return { list, detail, save };
}
