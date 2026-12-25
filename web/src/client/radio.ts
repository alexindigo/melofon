import { hasFeature } from '../protocol/capabilities.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { JsonValue, Me, RadioStation, Server } from '../protocol/types.ts';
import { absoluteHttpUrl } from '../protocol/urls.ts';
import { resolveArtwork } from './catalog-query.ts';
import {
  collectionPage,
  type CollectionPorts,
  createCollectionReads,
} from './collection-reads.ts';

export interface StationFields {
  name: string;
  streamUrl: string;
  homePageUrl: string;
}

export const browserRadioUnavailable =
  "This station can't play in the browser.";

const path = '/radio-stations';
const detailPath = (id: string) => `${path}/${encodeURIComponent(id)}`;

export function stationFields(fields: StationFields) {
  const name = fields.name.trim();
  if (!name) throw new Error('Enter a station name.');
  const streamUrl = absoluteHttpUrl(fields.streamUrl);
  if (!streamUrl) {
    throw new Error('Enter an absolute HTTP or HTTPS stream URL.');
  }
  const homePageUrl = absoluteHttpUrl(fields.homePageUrl);
  if (fields.homePageUrl.trim() && !homePageUrl) {
    throw new Error('Enter an absolute HTTP or HTTPS website URL.');
  }
  return {
    name,
    streamUrl: streamUrl.href,
    homePageUrl: homePageUrl?.href ?? null,
  };
}

export function createRadio(
  ports: CollectionPorts & { account(): Me | null; server(): Server | null },
) {
  const { api } = ports;
  const reads = createCollectionReads(
    ports,
    (changes) =>
      !!changes['radio-stations'] ||
      !!changes.libraries?.aspects.includes('catalog'),
  );
  const canWrite = () =>
    !!ports.account() && hasFeature(ports.server(), 'radio-write');

  function open() {
    const page = reads.page<RadioStation>();
    void page.start(collectionPage<
      'GET /radio-stations',
      'radioStations',
      RadioStation
    >(
      api,
      path,
      'radioStations',
      resolveArtwork,
    ));
    return page;
  }

  async function detail(
    id: string,
    signal: AbortSignal,
  ): Promise<RadioStation> {
    const { data, url } = await api.request<
      ApiResponse<'GET /radio-stations/{id}'>
    >(
      detailPath(id),
      { signal },
    );
    return resolveArtwork(data.radioStation, url);
  }

  async function stream(id: string, signal: AbortSignal) {
    if (!hasFeature(ports.server(), 'radio-stream')) {
      throw new Error(browserRadioUnavailable);
    }
    try {
      const { url, headers } = await api.request(`${detailPath(id)}/stream`, {
        method: 'HEAD',
        priority: 'interactive',
        signal,
      });
      return { url, contentType: headers.get('Content-Type') ?? '' };
    } catch (error) {
      // A HEAD failure has no structured response body to identify HLS.
      if (
        error instanceof ApiError &&
        (error.status === 502 || error.status === 415)
      ) {
        throw new Error(browserRadioUnavailable, { cause: error });
      }
      throw error;
    }
  }

  async function write(
    path: string,
    method: 'POST' | 'PATCH' | 'DELETE' | 'PUT',
    signal: AbortSignal,
    body?: JsonValue | Blob,
  ): Promise<void> {
    if (!canWrite()) throw new Error('Station editing is unavailable.');
    const at = api.generation;
    await api.request(path, { method, body, signal, priority: 'interactive' });
    const check = () => {
      signal.throwIfAborted();
      if (at !== api.generation) {
        throw new DOMException('Session changed', 'AbortError');
      }
    };
    check();
    await reads.refresh();
    check();
  }

  return {
    open,
    detail,
    stream,
    reset: reads.reset,
    canWrite,
    create: (fields: StationFields, signal: AbortSignal) =>
      write(path, 'POST', signal, stationFields(fields)),
    edit: (id: string, fields: StationFields, signal: AbortSignal) =>
      write(detailPath(id), 'PATCH', signal, stationFields(fields)),
    remove: (id: string, signal: AbortSignal) =>
      write(detailPath(id), 'DELETE', signal),
    uploadArtwork: (id: string, image: Blob, signal: AbortSignal) =>
      write(`${detailPath(id)}/artwork`, 'PUT', signal, image),
    removeArtwork: (id: string, signal: AbortSignal) =>
      write(`${detailPath(id)}/artwork`, 'DELETE', signal),
  };
}

export type Radio = ReturnType<typeof createRadio>;
