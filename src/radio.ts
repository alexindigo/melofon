// Shared station data validation. Protocol-specific write limits belong to hats.
import type { Store } from './store/index.ts';
import type { StationInput, StationRow } from './store/radio.ts';
import type { State } from './state.ts';
import { createImageFiles, ImageFileUnavailable } from './image-files.ts';
import { imageHeader, withinPixels } from './image-header.ts';
import { imagePixels } from './media.ts';
import type { Notify } from './notify.ts';
import { type Log, scopedLog } from './logging.ts';
import type { LookupNetwork } from './lookups/net.ts';
import { createCommandLane } from './command-authority.ts';

type InvalidStation = { invalid: string; field: keyof StationInput };
export type StationResult = StationRow | InvalidStation;

function validate(input: StationInput): StationInput | InvalidStation {
  const name = input.name.trim();
  if (!name) {
    return { invalid: 'Station name must not be empty', field: 'name' };
  }
  if (name.includes('\0')) {
    return { invalid: 'Station name must not contain NUL', field: 'name' };
  }
  for (const key of ['streamUrl', 'homePageUrl'] as const) {
    const value = input[key];
    if (value === null && key === 'homePageUrl') continue;
    try {
      const url = new URL(value!);
      if (
        !['http:', 'https:'].includes(url.protocol) || !url.hostname ||
        value?.includes('\0')
      ) {
        throw new Error();
      }
    } catch {
      return {
        invalid: `${key} must be an absolute http or https URL`,
        field: key,
      };
    }
  }
  return { ...input, name };
}

export interface StationImage {
  bytes: Uint8Array;
  format: string;
  sourceKind: 'radio-upload' | 'radio-stream';
}
export interface StationCover<T> {
  name: string;
  streamUrl: string;
  cover: T | null;
}

export function createRadio(store: Store, options: {
  dataDir?: string;
  state?: Pick<State, 'declare' | 'getTyped'>;
  notify?: Notify;
  log?: Log;
  network?: Pick<LookupNetwork, 'fetch'>;
  onStationChanged?: (id: string) => void;
} = {}) {
  const log = options.log ?? scopedLog('radio');
  const defaults: Record<string, number> = {
    maxArtworkBytes: 20971520,
    maxArtworkPixels: 64000000,
    artworkTimeoutMs: 10000,
    artworkRequestsPerMinute: 60,
  };
  for (const [key, value] of Object.entries(defaults)) {
    options.state?.declare(`radio.${key}`, {
      type: 'integer',
      minimum: 1,
      default: value,
    });
  }
  const setting = async (key: string) =>
    Number(await options.state?.getTyped(`radio.${key}`) ?? defaults[key]);
  const files = options.dataDir
    ? createImageFiles(options.dataDir, 'radio-images', 'radio artwork')
    : undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let ready = false;
  const streams = new Map<string, ReturnType<typeof createCommandLane>>();
  const changed = (id: string) =>
    options.notify?.emit(['library'], { radioStations: [id] }, 'all');
  const revoke = (id: string) => {
    const lane = streams.get(id);
    lane?.capture()?.cancel();
    if (!lane?.capture() && streams.get(id) === lane) streams.delete(id);
  };
  // One owner orders file reads, publication and retirement. No file/native work
  // occurs in a store slot, and a reader cannot race retirement of its source.
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      if (!ready && files) {
        await files.prune(await store.radio.imagePayloads());
        ready = true;
      }
      return operation();
    });
    tail = result.catch(() => {});
    return result;
  }

  async function saveStation(before: StationRow, input: StationInput) {
    const { id, streamUrl } = before;
    const moved = streamUrl !== input.streamUrl;
    const old = moved ? await store.radio.streamArtwork(id) : null;
    if (moved) revoke(id);
    const updated = await store.radio.update(id, input);
    if (updated) options.onStationChanged?.(id);
    if (updated && old && files) await files.retire(old);
    if (updated) changed(id);
    return updated;
  }

  return {
    list: () => store.radio.list(),
    page: store.radio.page,
    get: (id: string) => store.radio.get(id),
    artworkMaxBytes: () => setting('maxArtworkBytes'),
    /** Each of these stations with its own cover as `use` makes it, or null.
     * Unknown ones have no entry. Covers are read one after the other, so that
     * a page holds one at a time. `unavailable`: its cover cannot be read now,
     * but it has one. */
    covers<T>(
      ids: readonly string[],
      maxBytes: number,
      use: (image: StationImage) => Promise<T>,
      unavailable?: (id: string) => void,
    ): Promise<Map<string, StationCover<T>>> {
      return serial(async () => {
        const found = new Map<string, StationCover<T>>();
        for (const row of await store.radio.coverSources(ids)) {
          const { id, name, streamUrl, upload, stream } = row;
          const payload = upload ?? stream;
          let cover: T | null = null;
          if (payload && files) {
            try {
              const image = await files.read(payload, maxBytes);
              cover = await use({
                bytes: image.value,
                format: image.contentType,
                sourceKind: upload ? 'radio-upload' : 'radio-stream',
              });
            } catch (error) {
              if (!(error instanceof ImageFileUnavailable)) throw error;
              if (error.reason !== 'too_large') unavailable?.(id);
              log.event('radio_artwork_unavailable', {
                station: id,
                reason: error.reason,
              });
            }
          }
          found.set(id, { name, streamUrl, cover });
        }
        return found;
      });
    },
    /** Only the elected source opens this capability. Metadata remains external
     * content: the entered station host is the entire private-address grant. */
    streamArtwork(id: string, streamUrl: string, signal: AbortSignal) {
      let lane = streams.get(id);
      if (!lane) streams.set(id, lane = createCommandLane());
      const generation = lane.submit();
      const lifetime = AbortSignal.any([signal, generation.signal]);
      const images = createCommandLane();
      let previous: string | null | undefined;
      const jobs = new Set<Promise<void>>();
      const publish = (bytes: Uint8Array | null, current: AbortSignal) =>
        serial(async () => {
          if (current.aborted || !generation.isCurrent()) return;
          const station = await store.radio.forWriting.get(id);
          if (!station || station.streamUrl !== streamUrl || current.aborted) {
            return;
          }
          const maxBytes = await setting('maxArtworkBytes');
          const maxPixels = await setting('maxArtworkPixels');
          if (bytes) {
            if (!withinPixels(imageHeader(bytes), maxPixels)) return;
            try {
              await imagePixels(bytes, 1, 1);
            } catch {
              return;
            }
          }
          if (current.aborted || !files) return;
          const payload = bytes
            ? await files.save(bytes, maxBytes, maxPixels)
            : null;
          // Cancellation may happen during native validation or durable file I/O.
          if (current.aborted || !generation.isCurrent()) {
            if (payload) await files.retire(payload);
            return;
          }
          let result;
          try {
            result = await store.radio.setStreamArtwork(id, streamUrl, payload);
          } catch (error) {
            if (payload) await files.retire(payload);
            throw error;
          }
          if (!result) {
            if (payload) await files.retire(payload);
            return;
          }
          if (result.previous) await files.retire(result.previous);
          if (payload || result.previous) changed(id);
        });
      return {
        observe(value: string | null | undefined) {
          if (value === undefined || value === previous || lifetime.aborted) {
            return;
          }
          previous = value;
          const request = images.submit();
          const current = AbortSignal.any([lifetime, request.signal]);
          // Every new carrier retires the old cover before acquisition. Invalid,
          // absent or unavailable images reveal the deterministic name tile.
          const pending = (async () => {
            await publish(null, current);
            if (!value || !options.network || !files || current.aborted) return;
            let url: URL;
            try {
              url = new URL(value);
              if (
                !['http:', 'https:'].includes(url.protocol) || url.username ||
                url.password
              ) return;
            } catch {
              return;
            }
            const response = await options.network.fetch(
              {
                caller: 'core.radio-artwork',
                hosts: (url) => ['http:', 'https:'].includes(url.protocol),
                trustedHosts: [new URL(streamUrl).hostname],
                ratePerMinute: await setting('artworkRequestsPerMinute'),
                signal: current,
              },
              url.href,
              {},
              {
                timeoutMs: await setting('artworkTimeoutMs'),
                maxBytes: await setting('maxArtworkBytes'),
              },
            );
            if (!response.ok) return;
            const bytes = new Uint8Array(await response.arrayBuffer());
            const header = imageHeader(bytes);
            const mime = response.headers.get('content-type')?.split(';')[0]
              .trim().toLowerCase();
            if (!header || mime !== `image/${header.format}`) return;
            await publish(bytes, current);
          })().catch(() => {
            // Artwork is optional; failed external content never interrupts audio.
            // The preceding retirement has already exposed the name fallback.
          });
          jobs.add(pending);
          void pending.finally(() => jobs.delete(pending));
          return pending;
        },
        async close() {
          generation.cancel();
          if (!lane.capture() && streams.get(id) === lane) streams.delete(id);
          await Promise.all(jobs);
        },
      };
    },
    async putArtwork(id: string, bytes: Uint8Array) {
      const maxBytes = await setting('maxArtworkBytes');
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > maxBytes) {
        return { invalid: 'too_large' as const };
      }
      bytes = bytes.slice();
      return serial(async () => {
        if (!await store.radio.forWriting.get(id)) return null;
        const maxPixels = await setting('maxArtworkPixels');
        if (!withinPixels(imageHeader(bytes), maxPixels)) {
          return { invalid: 'invalid_image' as const };
        }
        // Header admission alone does not prove a decodable image. Validate the
        // first frame with the existing in-process decoder before publication.
        try {
          await imagePixels(bytes, 1, 1);
        } catch {
          return { invalid: 'invalid_image' as const };
        }
        if (!files) {
          throw new Error('A data directory is required for radio artwork');
        }
        const payload = await files.save(bytes, maxBytes, maxPixels);
        let previous;
        try {
          previous = await store.radio.setArtwork(id, payload);
        } catch (error) {
          await files.retire(payload);
          throw error;
        }
        if (!previous) {
          await files.retire(payload);
          return null;
        }
        if (previous.previous) await files.retire(previous.previous);
        options.notify?.emit(['library'], { radioStations: [id] }, 'all');
        return { ok: true as const };
      });
    },
    removeArtwork(id: string) {
      return serial(async () => {
        const previous = await store.radio.setArtwork(id, null);
        if (!previous) return false;
        if (previous.previous && files) await files.retire(previous.previous);
        if (previous.previous) {
          options.notify?.emit(['library'], { radioStations: [id] }, 'all');
        }
        return true;
      });
    },
    async create(
      input: StationInput,
    ): Promise<StationResult> {
      const checked = validate(input);
      if ('invalid' in checked) return checked;
      const result = await store.radio.create(checked);
      changed(result.id);
      return result;
    },
    async update(
      id: string,
      input: StationInput,
    ): Promise<StationResult | null> {
      const checked = validate(input);
      if ('invalid' in checked) return checked;
      return await serial(async () => {
        const before = await store.radio.forWriting.get(id);
        return before && await saveStation(before, checked);
      });
    },
    patch(
      id: string,
      changes: Partial<StationInput>,
    ): Promise<StationResult | null> {
      // Merge omitted fields in the same lane as station and artwork writes.
      return serial(async () => {
        const before = await store.radio.forWriting.get(id);
        if (!before) return null;
        const checked = validate({
          name: changes.name ?? before.name,
          streamUrl: changes.streamUrl ?? before.streamUrl,
          homePageUrl: changes.homePageUrl === undefined
            ? before.homePageUrl
            : changes.homePageUrl,
        });
        if ('invalid' in checked) return checked;
        return await saveStation(before, checked);
      });
    },
    async delete(id: string): Promise<boolean> {
      return await serial(async () => {
        revoke(id);
        const payload = await store.radio.artwork(id);
        const stream = await store.radio.streamArtwork(id);
        const deleted = await store.radio.delete(id);
        if (deleted) {
          options.onStationChanged?.(id);
          changed(id);
        }
        if (deleted && payload && files) await files.retire(payload);
        if (deleted && stream && files) await files.retire(stream);
        return deleted;
      });
    },
  };
}
