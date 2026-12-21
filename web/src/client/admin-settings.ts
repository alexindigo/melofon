import type { Page } from '../protocol/types.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';
import type {
  SchemaField,
  SettingChange,
  SettingSchema,
  SettingValue,
} from './schema-settings.ts';

interface ServerSetting {
  key: string;
  owner: string;
  category: string;
  schema: SettingSchema;
  value: SettingValue;
  default: SettingValue;
  revision: number;
  source: 'stored' | 'default';
  isWriteOnly: boolean;
  isSet: boolean;
  isInvalid: boolean;
}

export function serverField(setting: ServerSetting): SchemaField {
  const secret = setting.isWriteOnly || setting.schema.writeOnly;
  return {
    key: setting.key,
    schema: {
      ...setting.schema,
      default: secret ? undefined : setting.default,
    },
    value: secret ? null : setting.value,
    revision: setting.revision,
    source: setting.source,
    invalid: setting.isInvalid,
    secret: secret ? { isSet: setting.isSet } : undefined,
  };
}

export function createAdminSettings(ports: SettingsPorts) {
  const right = 'admin.settings';
  const root = '/admin/settings';
  function list() {
    return createSettingsRead(ports, async function read(signal) {
      const { settings } = await adminRequest<
        Page & { settings: ServerSetting[] }
      >(
        ports,
        right,
        root,
        { signal },
      );
      // Plugin configuration has its own right and approval UI.
      return settings.filter((setting) => !setting.owner.startsWith('plugin:'));
    }, (changes) => !!changes.settings);
  }
  function detail(key: string) {
    return createSettingsRead(ports, async function read(signal) {
      const { setting } = await adminRequest<{ setting: ServerSetting }>(
        ports,
        right,
        `${root}/${encodeURIComponent(key)}`,
        { signal },
      );
      return setting.owner.startsWith('plugin:') ? [] : [setting];
    }, (changes) => {
      const ids = changes.settings?.ids;
      return ids === '*' || !!ids?.includes(key);
    });
  }
  function save(changes: readonly SettingChange[]) {
    return adminRequest<{ settings: ServerSetting[] }>(ports, right, root, {
      method: 'PATCH',
      body: {
        changes: changes.map(({ key, value, revision }) => ({
          key,
          value,
          revision,
        })),
      },
      priority: 'interactive',
    });
  }
  return { list, detail, save };
}
