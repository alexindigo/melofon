import type { ArtworkService } from '../artwork.ts';
import type { ArtworkPreview, ArtworkReference } from '../store/artwork.ts';
import type { ArtworkRules } from '../store/artwork-looks.ts';
import type { Store } from '../store/index.ts';
import type { State } from '../state.ts';
import type { Notify } from '../notify.ts';
import { type QueueClock, systemClock, timerDelay } from '../lookups/queue.ts';
import { type Log, scopedLog } from '../logging.ts';
import { createArtworkFactsHost } from './facts-host.ts';

/** Songs, albums and artists described together. Pictures which were never read are read
 * at the same time, so this also bounds how many of them are in memory. */
const PAGE = 25;
/** Items taken from the store at once. */
const TOGETHER = 200;
/** What could not be read or computed is tried again after a day. */
const RETRY_AFTER_MS = 86400000;
/** Raise it when previews are computed in another way, together with the
 * version which the store keeps with each preview. */
const COMPUTATION = 2;
/** Settings which decide what a picture is, by what depends on them. */
const SETTINGS = {
  everything: ['maxSourceMegabytes', 'maxPixels'],
  playlist: ['playlistTileSize'],
  radio: ['radioTileSize', 'radioTileCharacters'],
};
const NAMED = ['playlists', 'radioStations', 'podcasts'];

/** Whether after this change a picture may be missing. */
export function concernsArtwork(
  types: readonly string[],
  keys: Record<string, string[]> | undefined,
): boolean {
  return types.includes('database') || types.includes('proposals') ||
    types.includes('settings') &&
      Object.values(SETTINGS).flat().some((name) =>
        keys?.settings?.includes(`artwork.${name}`) ?? true
      ) ||
    NAMED.some((name) => keys?.[name]?.length);
}

/** Songs, albums and artists are read in sets. Everything else may have to draw
 * its picture first, so it is taken one at a time. */
export function artworkPages(
  refs: readonly ArtworkReference[],
): ArtworkReference[][] {
  const { covers = [], others = [] } = Object.groupBy(
    refs,
    ({ kind }) =>
      kind === 'song' || kind === 'album' || kind === 'artist'
        ? 'covers'
        : 'others',
  );
  const pages: ArtworkReference[][] = [];
  for (let at = 0; at < covers.length; at += PAGE) {
    pages.push(covers.slice(at, at + PAGE));
  }
  return [...pages, ...others.map((ref) => [ref])];
}

/** Whether a folder can be listed, as a scan would try it. */
async function reachable(path: string): Promise<boolean> {
  try {
    for await (const _entry of Deno.readDir(path)) break;
    return true;
  } catch {
    return false;
  }
}

/** Works off the list of items whose picture was not looked at yet, and
 * computes only missing previews. Requests only read facts; no request starts,
 * waits for, or owns background computation. */
export function createArtworkBackground(options: {
  artwork: ArtworkService;
  store: Pick<Store, 'artwork' | 'artworkLooks' | 'catalog'>;
  state: State;
  notify: Notify;
  /** While it runs nothing is looked at. Its end is announced as `scan`. */
  scanning?: () => Promise<boolean>;
  clock?: QueueClock;
  log?: Log;
  workerUrl?: URL;
  onComputing?: () => void;
}) {
  const { artwork, store, state } = options;
  const clock = options.clock ?? systemClock;
  const host = createArtworkFactsHost(
    state,
    options.workerUrl,
    options.onComputing,
  );
  const log = options.log ?? scopedLog('artwork');
  let closed = false;
  let running: Promise<void> | undefined;
  /** Something may have been added to the list. */
  let again = false;
  /** Failures may be tried again, as after every start. */
  let retry = false;
  let scanning = false;
  let rules: ArtworkRules | undefined;
  let cancelTimer: (() => void) | undefined;
  const failed = (error: unknown, sourceHash?: string) => {
    if (!closed) log.event('artwork_facts_failed', { sourceHash, error });
  };

  async function readRules(): Promise<ArtworkRules> {
    const values = async (names: string[]) =>
      JSON.stringify(
        await Promise.all(
          names.map((name) => state.getTyped(`artwork.${name}`)),
        ),
      );
    return {
      everything: `${COMPUTATION} ${await values(SETTINGS.everything)}`,
      playlist: await values(SETTINGS.playlist),
      radio: await values(SETTINGS.radio),
    };
  }

  /** Adds the preview of what this item shows now. Whether it is known. */
  async function compute(
    ref: ArtworkReference,
    previews: Map<string, ArtworkPreview>,
  ): Promise<boolean> {
    let sourceHash: string | undefined;
    try {
      const pixels = await artwork.pixels(ref, {
        username: ref.username ?? undefined,
        size: 100,
      });
      if (pixels.kind !== 'pixels' || closed) return pixels.kind === 'unknown';
      // The picture may have been replaced since it was described: the preview
      // belongs to the one which these pixels are from.
      const { descriptor } = pixels;
      if (descriptor.thumbHash) return true;
      sourceHash = descriptor.sourceHash;
      previews.set(sourceHash, await host.compute(pixels));
      return true;
    } catch (error) {
      failed(error, sourceHash);
      return false;
    }
  }

  /** Looks at a page. Returns the items which could not be finished, or one of
   * whose sources could not be read. One which cannot be described hides no
   * other. `computed` tells for each picture of this pass how that went. */
  async function look(
    page: ArtworkReference[],
    computed: Map<string, boolean>,
  ): Promise<ArtworkReference[]> {
    const unfinished: ArtworkReference[] = [];
    // Each write may wait for the disk, and requests wait with it.
    const previews = new Map<string, ArtworkPreview>();
    try {
      const username = page[0].username ?? undefined;
      const uncertain = new Set<unknown>();
      const described = await artwork.describePage(page, {
        username,
        uncertain: (ref) => uncertain.add(ref),
      });
      for (const [i, item] of described.entries()) {
        if (closed) break;
        let finished = !uncertain.has(page[i]);
        if (item.kind === 'image' && !item.descriptor.thumbHash) {
          const { sourceHash } = item.descriptor;
          if (!computed.has(sourceHash)) {
            computed.set(sourceHash, await compute(page[i], previews));
          }
          finished &&= computed.get(sourceHash)!;
        }
        if (!finished) unfinished.push(page[i]);
      }
      if (closed || !previews.size) return unfinished;
      try {
        await store.artwork.savePreviews(previews);
      } catch (error) {
        failed(error);
        for (const hash of previews.keys()) computed.set(hash, false);
        return page;
      }
    } catch (error) {
      if (page.length === 1) {
        failed(error);
        return page;
      }
      for (const ref of page) {
        if (closed) break;
        unfinished.push(...await look([ref], computed));
      }
    }
    return unfinished;
  }

  async function awayLibraries(): Promise<string[]> {
    const away: string[] = [];
    for (const { id, path } of await store.catalog.listLibraries()) {
      if (!await reachable(path)) away.push(id);
    }
    return away;
  }

  async function pass(): Promise<void> {
    if (retry) {
      retry = false;
      await store.artworkLooks.retry();
    }
    await store.artworkLooks.record(rules ??= await readRules());
    let open = await store.artworkLooks.open(clock.now());
    let away = open.due || open.libraries.length ? await awayLibraries() : [];
    if (open.due || open.libraries.some((id) => !away.includes(id))) {
      if (away.length || open.libraries.length) {
        await store.artworkLooks.waitFor(away);
      }
      const computed = new Map<string, boolean>();
      for (;;) {
        const { refs, upTo } = await store.artworkLooks.due(
          clock.now(),
          TOGETHER,
        );
        for (const page of artworkPages(refs)) {
          if (closed || scanning) return;
          const unfinished = await look(page, computed);
          if (closed) return;
          if (unfinished.length) {
            const now = await awayLibraries();
            if (now.join() !== away.join()) {
              await store.artworkLooks.waitFor(away = now);
            }
          }
          await store.artworkLooks.finish(page, upTo, unfinished, {
            notBeforeMs: clock.now() + RETRY_AFTER_MS,
            library: away[0] ?? null,
          });
        }
        if (refs.length < TOGETHER) break;
      }
      open = await store.artworkLooks.open(clock.now());
    }
    cancelTimer?.();
    cancelTimer = open.nextMs === null || closed
      ? undefined
      : clock.schedule(wake, timerDelay(open.nextMs, clock.now()));
  }
  async function passes(): Promise<void> {
    try {
      // The same change is announced to several audiences at once.
      await Promise.resolve();
      while (again && !closed && !scanning) {
        again = false;
        await pass();
      }
    } catch (error) {
      failed(error);
    } finally {
      running = undefined;
    }
  }
  function wake() {
    if (closed) return;
    again = true;
    running ??= passes();
  }
  async function followScan() {
    scanning = await options.scanning?.().catch(() => false) ?? false;
    wake();
  }
  const refresh = () => {
    retry = true;
    wake();
  };
  const unsubscribe = options.notify.subscribe((types, keys) => {
    if (types.includes('settings')) rules = undefined;
    if (types.includes('scan')) following = followScan();
    if (concernsArtwork(types, keys)) wake();
  });
  retry = true;
  let following = followScan();
  return {
    /** Looks again at whatever failed. */
    refresh,
    /** Core lifecycle/test synchronization only, never used by a hat. */
    async idle() {
      await following;
      while (running) await running;
    },
    async close() {
      closed = true;
      unsubscribe();
      cancelTimer?.();
      await host.close();
      await following;
      await running;
    },
  };
}
