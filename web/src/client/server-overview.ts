import type { ApiResponse } from '../protocol/responses.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

export function createServerOverview(ports: SettingsPorts) {
  const right = 'admin.serverDiagnostics';
  return function overview() {
    return createSettingsRead(ports, async function read(signal) {
      const [{ server }, { statistics }] = await Promise.all([
        adminRequest<ApiResponse<'GET /server'>>(ports, right, '/server', {
          signal,
        }),
        adminRequest<ApiResponse<'GET /statistics'>>(
          ports,
          right,
          '/statistics',
          { signal },
        ),
      ]);
      return { server, statistics };
    }, (changes) => !!(changes.libraries || changes.scans || changes.hats));
  };
}
