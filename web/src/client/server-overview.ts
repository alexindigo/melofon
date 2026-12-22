import type { Server } from '../protocol/types.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

interface CatalogStatistics {
  songCount: number;
  videoCount: number;
  durationMs: number;
  albumCount: number;
  artistCount: number;
  browseArtistCount: number;
}

export function createServerOverview(ports: SettingsPorts) {
  const right = 'admin.serverDiagnostics';
  return function overview() {
    return createSettingsRead(ports, async function read(signal) {
      const [{ server }, { statistics }] = await Promise.all([
        adminRequest<{ server: Server }>(ports, right, '/server', { signal }),
        adminRequest<{ statistics: CatalogStatistics }>(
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
