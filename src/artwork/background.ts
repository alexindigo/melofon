import type { ArtworkService } from '../artwork.ts';
import type { ArtworkPreview, ArtworkReference } from '../store/artwork.ts';
import type { Store } from '../store/index.ts';
import type { State } from '../state.ts';
import type { Notify } from '../notify.ts';
import { type QueueClock, systemClock, timerDelay } from '../lookups/queue.ts';
import { type Log, scopedLog } from '../logging.ts';
import { createArtworkFactsHost } from './facts-host.ts';
import { isCancelled } from '../acquisition.ts';
import { libraryCall } from '../library-files.ts';

/** Songs, albums and artists described together. Pictures which were never read are read
 * at the same time, so this also bounds how many of them are in memory. */
const PAGE = 25;
/** Items taken from the store at once. */
const TOGETHER = 200;
/** Pictures which a list may have left out are announced in groups, since every
 * announcement makes the apps read their lists again. */
const ANNOUNCED = 20;
/** What could not be read or computed is tried again after a day. */
const RETRY_AFTER_MS = 86400000;
/** Raise it when previews are computed in another way, together with the
 * version which the store keeps with each preview. */
const COMPUTATION = 2;
/** Settings which decide what a picture is. */
const SETTINGS = [
  'maxSourceMegabytes',
  'maxPixels',
  'playlistTileSize',
  'radioTileSize',
  'radioTileCharacters',
].map((name) => `artwork.${name}`);
const NAMED = ['playlists', 'radioStations', 'podcasts'];
/** These alone tell that a picture is ready. Changes come with `library`. */
const READY = ['playlists', 'radioStations'];

/** Whether after this change a picture may be missing. */
export function concernsArtwork(
  types: readonly string[],
  keys: Record<string, string[]> | undefined,
): boolean {
  if (types.every((type) => READY.includes(type))) return false;
  return types.includes('database') || types.includes('proposals') ||
    types.includes('settings') &&
      SETTINGS.some((name) => keys?.settings?.includes(name) ?? true) ||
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
    return await libraryCall(path, async () => {
      for await (const _entry of Deno.readDir(path)) break;
      return true;
    });
  } catch (error) {
    // A stop says nothing about the folder.
    if (isCancelled(error)) throw error;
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
  /** Announces the pictures of these playlists to everybody who sees them. */
  pictured?: (playlists: readonly string[]) => Promise<void>;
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
  /** Drawn or previewed, but not announced yet. */
  const ready = { playlist: new Set<string>(), radio: new Set<string>() };
  /** So many of them could not be announced the last time. */
  let kept = 0;
  const waiting = () => ready.playlist.size + ready.radio.size - kept;
  let scanning = false;
  /** The settings, and which of their changes they were read after. */
  let rules: { values: string; after: number } | undefined;
  let changes = 0;
  let cancelTimer: (() => void) | undefined;
  const failed = (error: unknown, sourceHash?: string) => {
    if (!closed) log.event('artwork_facts_failed', { sourceHash, error });
  };

  const readRules = async () =>
    `${COMPUTATION} ${
      JSON.stringify(
        await Promise.all(SETTINGS.map((name) => state.getTyped(name))),
      )
    }`;

  /** Adds the preview of what this item shows now, unless it is stored. That
   * may be another picture than `described`, which is not done by that. */
  async function compute(
    ref: ArtworkReference,
    described: string,
    previews: Map<string, ArtworkPreview>,
    stored: Map<string, boolean>,
  ): Promise<void> {
    let sourceHash = described;
    try {
      const pixels = await artwork.pixels(ref, {
        username: ref.username ?? undefined,
        size: 100,
      });
      if (pixels.kind === 'unavailable') stored.set(described, false);
      if (pixels.kind !== 'pixels' || closed) return;
      const { descriptor } = pixels;
      sourceHash = descriptor.sourceHash;
      if (descriptor.thumbHash) stored.set(sourceHash, true);
      else if (!previews.has(sourceHash) && !stored.get(sourceHash)) {
        previews.set(sourceHash, await host.compute(pixels));
      }
    } catch (error) {
      failed(error, sourceHash);
      stored.set(described, false);
    }
  }

  /** Playlists and stations are drawn. A list which was read before shows them
   * without a picture. Playlists whose readers cannot be found now are kept for
   * the next pass, which every scan and every change of a picture brings. After
   * a restart nobody waits for them: apps read their lists again anyway. */
  async function announce(): Promise<void> {
    const radioStations = [...ready.radio];
    if (radioStations.length) {
      ready.radio.clear();
      options.notify.emit(['radioStations'], { radioStations }, 'all');
    }
    const playlists = [...ready.playlist];
    kept = 0;
    if (!playlists.length) return;
    // More may be drawn while their readers are looked up.
    ready.playlist.clear();
    try {
      await options.pictured?.(playlists);
    } catch (error) {
      failed(error);
      for (const id of playlists) ready.playlist.add(id);
      kept = playlists.length;
    }
  }

  /** Looks at a page. Returns the items which are not finished. Only those are
   * for whose described picture a preview is stored, or which certainly have no
   * picture: everything of them could be read. One which cannot be described
   * hides no other. `stored` tells of the pictures of this pass whether their
   * preview is, or could not be computed. */
  async function look(
    page: ArtworkReference[],
    stored: Map<string, boolean>,
  ): Promise<ArtworkReference[]> {
    // Each write may wait for the disk, and requests wait with it.
    const previews = new Map<string, ArtworkPreview>();
    try {
      const username = page[0].username ?? undefined;
      const uncertain = new Set<unknown>();
      const described = await artwork.describePage(page, {
        username,
        uncertain: (ref) => uncertain.add(ref),
      });
      const wanted = described.map((item) =>
        item.kind === 'image' && !item.descriptor.thumbHash
          ? item.descriptor.sourceHash
          : null
      );
      for (const [i, hash] of wanted.entries()) {
        if (closed) return page;
        if (hash !== null && !stored.has(hash) && !previews.has(hash)) {
          await compute(page[i], hash, previews, stored);
        }
      }
      const saved = await store.artwork.savePreviews(previews).then(
        () => true,
        (error) => (failed(error), false),
      );
      for (const hash of previews.keys()) stored.set(hash, saved);
      for (const [i, ref] of page.entries()) {
        const { kind, id } = ref;
        const item = described[i];
        if (kind !== 'playlist' && kind !== 'radio') continue;
        // Another item with the same picture may have brought its preview.
        if (item.kind === 'image' && stored.get(item.descriptor.sourceHash)) {
          ready[kind].add(id);
        }
      }
      return page.filter((ref, i) =>
        uncertain.has(ref) || wanted[i] !== null && !stored.get(wanted[i]!)
      );
    } catch (error) {
      if (page.length === 1) {
        failed(error);
        return page;
      }
      if (closed) return page;
      const unfinished: ArtworkReference[] = [];
      for (const ref of page) unfinished.push(...await look([ref], stored));
      return unfinished;
    }
  }

  async function awayLibraries(): Promise<string[]> {
    const away: string[] = [];
    for (const { id, path } of await store.catalog.forWriting.listLibraries()) {
      if (!await reachable(path)) away.push(id);
    }
    return away;
  }

  async function pass(): Promise<void> {
    if (retry) {
      retry = false;
      await store.artworkLooks.retry();
    }
    const after = changes;
    if (rules?.after !== after) rules = { values: await readRules(), after };
    await store.artworkLooks.record(rules.values);
    let open = await store.artworkLooks.open(clock.now());
    let away = open.due || open.libraries.length ? await awayLibraries() : [];
    if (open.due || open.libraries.some((id) => !away.includes(id))) {
      if (away.length || open.libraries.length) {
        await store.artworkLooks.waitFor(away);
      }
      const stored = new Map<string, boolean>();
      for (;;) {
        const { refs, upTo } = await store.artworkLooks.due(
          clock.now(),
          TOGETHER,
        );
        for (const page of artworkPages(refs)) {
          if (closed || scanning) return;
          const unfinished = await look(page, stored);
          // Under another setting it may have been another picture.
          if (closed || changes !== after) return;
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
          if (waiting() >= ANNOUNCED) {
            await announce();
          }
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
        try {
          await pass();
        } finally {
          if (!closed) await announce();
        }
      }
    } catch (error) {
      failed(error);
    } finally {
      running = undefined;
      // Drawn while the last ones were announced. The end of a scan wakes, too.
      if (!scanning && waiting() > 0) wake();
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
  // Requests draw, too. Those who read a list before that are told as well.
  const stopDrawn = artwork.onDrawn(({ kind, id }) => {
    ready[kind].add(id);
    if (!running) wake();
  });
  const stopLooks = store.artworkLooks.onLook(wake);
  const refresh = () => {
    retry = true;
    wake();
  };
  const unsubscribe = options.notify.subscribe((types, keys) => {
    if (types.includes('scan')) following = followScan();
    if (!concernsArtwork(types, keys)) return;
    if (types.includes('settings')) changes++;
    wake();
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
      stopDrawn();
      stopLooks();
      cancelTimer?.();
      await host.close();
      await following;
      await running;
    },
  };
}
