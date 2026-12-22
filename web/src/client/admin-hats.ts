import { ApiError } from '../protocol/errors.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

interface Hat {
  name: string;
  state: 'found' | 'loaded' | 'active' | 'failed';
  isActive: boolean;
  isPendingRestart: boolean;
  isSetup: boolean;
  errors: {
    phase: string;
    code: string;
    message: string;
    file: string | null;
  }[];
  mounts: { folder: string; prefix: string }[];
  ports: { claimed: number[]; actual: number[] };
  settings: string[];
}

interface Hats {
  hats: Hat[];
  isRestartRequired: boolean;
}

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
      (signal) => adminRequest<Hats>(ports, right, root, { signal }),
      (changes) => !!changes.hats,
    );
  }
  function rescan() {
    return adminRequest<Hats>(ports, right, `${root}/rescan`, {
      method: 'POST',
      priority: 'interactive',
    });
  }
  function setActive(hat: Hat, isActive: boolean) {
    const blocked = hatToggleBlocked(hat, isActive);
    if (blocked) {
      return Promise.reject(
        new ApiError(409, { code: 'hat_unavailable', message: blocked }),
      );
    }
    return adminRequest<{ hat: Hat }>(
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
