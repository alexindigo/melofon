import type { Hat } from '../protocol/admin.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

export function hatToggleBlocked(
  hat: Pick<Hat, 'name' | 'state' | 'isSetup'>,
  isActive: boolean,
) {
  if (hat.isSetup) return 'Reserved for server setup.';
  if (!isActive && (hat.name === 'ui' || hat.name === 'melofon')) {
    // The UI and its native API are separate shipped hats.
    return 'Required by this WebUI.';
  }
  if (hat.state === 'failed') {
    return 'Resolve the hat error before changing activation.';
  }
}

export function createAdminHats(ports: SettingsPorts) {
  const right = 'admin.hats';
  const root = '/admin/hats';
  function list() {
    return createSettingsRead(
      ports,
      (signal) =>
        adminRequest<ApiResponse<'GET /admin/hats'>>(ports, right, root, {
          signal,
        }),
      (changes) => !!changes.hats,
    );
  }
  function rescan() {
    return adminRequest<ApiResponse<'POST /admin/hats/rescan'>>(
      ports,
      right,
      `${root}/rescan`,
      { method: 'POST', priority: 'interactive' },
    );
  }
  function setActive(hat: Hat, isActive: boolean) {
    const blocked = hatToggleBlocked(hat, isActive);
    if (blocked) {
      return Promise.reject(
        new ApiError(409, { code: 'hat_unavailable', message: blocked }),
      );
    }
    return adminRequest<ApiResponse<'PUT /admin/hats/{name}/active'>>(
      ports,
      right,
      `${root}/${encodeURIComponent(hat.name)}/active`,
      {
        method: 'PUT',
        body: { isActive },
        priority: 'interactive',
      },
    );
  }
  return { list, rescan, setActive };
}
