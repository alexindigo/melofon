import { hasFeature } from '../protocol/capabilities.ts';
import { ApiError } from '../protocol/errors.ts';
import type { JsonValue, Me, Server, UserRef } from '../protocol/types.ts';
import { absoluteHttpUrl, resolveMediaUrl } from '../protocol/urls.ts';
import {
  collectionPage,
  type CollectionPorts,
  createCollectionReads,
} from './collection-reads.ts';
import { createState } from './state.ts';

export type ShareKind = 'song' | 'album' | 'playlist';
export interface Share {
  id: string;
  url: string;
  owner: UserRef;
  kind: ShareKind | 'artist';
  ids: string[];
  description: string | null;
  expiresAtMs: number | null;
  isDownloadable: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  lastVisitedAtMs: number | null;
  visitCount: number;
}
export interface ShareFields {
  description: string;
  expiry: string;
  expiresAt: string;
  downloadable: string;
}

export function isShareKind(kind: string): kind is ShareKind {
  return kind === 'song' || kind === 'album' || kind === 'playlist';
}

export function shareDateInput(ms: number): string {
  const time = new Date(ms);
  return new Date(ms - time.getTimezoneOffset() * 60_000).toISOString().slice(
    0,
    16,
  );
}

export function shareFields(fields: ShareFields, existing?: Share) {
  const description = fields.description.trim() || null;
  let expiresAtMs: number | null | undefined;
  if (fields.expiry === 'never') expiresAtMs = null;
  else if (fields.expiry === 'date') {
    const asDate = Date.parse(fields.expiresAt);
    if (!Number.isFinite(asDate) || asDate < 0) {
      throw new Error('Enter an expiration date and time.');
    }
    if (
      existing?.expiresAtMs == null ||
      shareDateInput(existing.expiresAtMs) !== fields.expiresAt
    ) expiresAtMs = asDate;
  }
  return {
    ...(description !== existing?.description && { description }),
    ...(expiresAtMs !== undefined && expiresAtMs !== existing?.expiresAtMs &&
      { expiresAtMs }),
    ...(fields.downloadable !== 'default' && {
      isDownloadable: fields.downloadable === 'yes',
    }),
  };
}

export function createShares(
  ports: CollectionPorts & {
    server(): Server | null;
    account(): Me | null;
    copy(text: string): Promise<boolean>;
  },
) {
  const { api, events } = ports;
  const reads = createCollectionReads(ports, (changes) => !!changes.shares);
  const state = (ports.factory ?? createState)({ enabled: false });
  let probe: AbortController | undefined;
  const supported = () =>
    !!ports.account() && hasFeature(ports.server(), 'shares');
  const available = () => supported() && state.state.enabled;
  const path = '/shares';

  function resolve(share: Share, response: string): Share {
    const url = resolveMediaUrl(response, share.url);
    return { ...share, url: absoluteHttpUrl(url.href)?.href ?? '' };
  }

  function disabled(error: unknown) {
    return error instanceof ApiError && error.code === 'sharing_disabled';
  }

  function check(at: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (at !== api.generation) {
      throw new DOMException('Session changed', 'AbortError');
    }
  }

  // Feature discovery identifies servers with the API; the collection tells
  // whether the operator enabled sharing, without needing admin rights.
  async function refreshAvailability() {
    if (!supported()) return;
    probe?.abort();
    const request = probe = new AbortController();
    const at = api.generation;
    const owns = () => probe === request && api.generation === at;
    try {
      await api.request(`${path}?limit=1`, { signal: request.signal });
      if (owns()) state.update({ enabled: true });
    } catch (error) {
      if (owns() && disabled(error)) state.update({ enabled: false });
    }
  }
  events.onReconnect(() => void refreshAvailability());
  events.onChanged((changes) => {
    if (changes.settings || changes.shares) void refreshAvailability();
  });

  function start() {
    if (!probe) void refreshAvailability();
  }

  function open() {
    const page = reads.page<Share>();
    const read = collectionPage<'shares', Share>(api, path, 'shares', resolve);
    void page.start(async (offset, signal) => {
      const at = api.generation;
      try {
        return await read(offset, signal);
      } catch (error) {
        check(at, signal);
        if (disabled(error)) state.update({ enabled: false });
        throw error;
      }
    });
    return page;
  }

  async function write(
    path: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    signal: AbortSignal,
    body?: JsonValue,
  ) {
    if (!available()) throw new Error('Sharing is unavailable.');
    const at = api.generation;
    try {
      const { data, url } = await api.request<{ share: Share }>(path, {
        method,
        body,
        signal,
        priority: 'interactive',
      });
      check(at, signal);
      await reads.refresh();
      check(at, signal);
      return data?.share ? resolve(data.share, url) : undefined;
    } catch (error) {
      check(at, signal);
      if (disabled(error)) state.update({ enabled: false });
      throw error;
    }
  }

  const detailPath = (id: string) => `${path}/${encodeURIComponent(id)}`;
  return {
    available,
    start,
    open,
    reset() {
      probe?.abort();
      probe = undefined;
      reads.reset();
      state.update({ enabled: false });
    },
    create: (
      kind: ShareKind,
      ids: string[],
      fields: ShareFields,
      signal: AbortSignal,
    ) => write(path, 'POST', signal, { kind, ids, ...shareFields(fields) }),
    edit: (share: Share, fields: ShareFields, signal: AbortSignal) =>
      write(detailPath(share.id), 'PATCH', signal, shareFields(fields, share)),
    remove: (id: string, signal: AbortSignal) =>
      write(detailPath(id), 'DELETE', signal),
    async copy(share: Share) {
      const url = absoluteHttpUrl(share.url);
      if (!url || !available()) return false;
      const at = api.generation;
      return await ports.copy(url.href) && at === api.generation;
    },
  };
}

export type Shares = ReturnType<typeof createShares>;
