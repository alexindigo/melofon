import type { Setting } from '../protocol/admin.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';
import type { SchemaField, SettingChange } from './schema-settings.ts';

export function serverField(setting: Setting): SchemaField {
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
        ApiResponse<'GET /admin/settings'>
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
      const { setting } = await adminRequest<
        ApiResponse<'GET /admin/settings/{key}'>
      >(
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
    return adminRequest<ApiResponse<'PATCH /admin/settings'>>(
      ports,
      right,
      root,
      {
        method: 'PATCH',
        body: {
          changes: changes.map(({ key, value, revision }) => ({
            key,
            value,
            revision,
          })),
        },
        priority: 'interactive',
      },
    );
  }
  return { list, detail, save };
}
