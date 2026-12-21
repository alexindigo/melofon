import { hasFeature } from '../protocol/capabilities.ts';
import type { Me, Server } from '../protocol/types.ts';
import { apiUrl } from '../protocol/urls.ts';
import type { createPreferences } from './preferences.ts';

export type DownloadKind = 'song' | 'album' | 'artist' | 'playlist';
export const downloadTagPreference = 'ui.downloadId3';

export function isDownloadKind(kind: string): kind is DownloadKind {
  return kind === 'song' || kind === 'album' || kind === 'artist' ||
    kind === 'playlist';
}

export function createDownloads(ports: {
  baseUri: string;
  server(): Server | null;
  account(): Me | null;
  preferences: Pick<ReturnType<typeof createPreferences>, 'state' | 'update'>;
}) {
  const available = () =>
    !!ports.account() && hasFeature(ports.server(), 'downloads');
  const preferenceReady = () => !!ports.preferences.state.snapshot;
  const compatibleTags = () =>
    ports.preferences.state.snapshot?.preferences[downloadTagPreference] ===
      'v2.3';

  return {
    available,
    compatibleTags,
    preferenceReady,
    setCompatibleTags(compatible: boolean) {
      if (available() && preferenceReady()) {
        ports.preferences.update({
          [downloadTagPreference]: compatible ? 'v2.3' : null,
        });
      }
    },
    link(kind: string, id: string) {
      // A failed initial read is still unknown, not a choice of default tags.
      if (!available() || !preferenceReady() || !isDownloadKind(kind)) {
        return null;
      }
      const url = apiUrl(
        ports.baseUri,
        `/${kind}s/${encodeURIComponent(id)}/download`,
      );
      if (compatibleTags()) url.searchParams.set('id3', 'v2.3');
      return url.href;
    },
  };
}

export type Downloads = ReturnType<typeof createDownloads>;
