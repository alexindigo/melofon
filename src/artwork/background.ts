import type { ArtworkService } from '../artwork.ts';
import type { ArtworkNames, ArtworkReference } from '../store/artwork.ts';
import type { Store } from '../store/index.ts';
import type { State } from '../state.ts';
import type { Notify } from '../notify.ts';
import { type Log, scopedLog } from '../logging.ts';
import { createArtworkFactsHost } from './facts-host.ts';

const NAMED = ['playlists', 'radioStations', 'podcasts', 'proposals'] as const;
/** Songs, albums and artists described together. Pictures which were never read are read
 * at the same time, so this also bounds how many of them are in memory. */
const PAGE = 25;

/** What a change makes worth a look: everything, the items it names, or
 * nothing. Whatever has no name is found after the next scan. */
export function changedArtwork(
  types: readonly string[],
  keys: Record<string, string[]> | undefined,
): 'all' | ArtworkNames | null {
  // A scan announces its end once the covers it found are reconciled. A cover
  // written into its folder is announced as proposals without names.
  if (
    types.includes('database') ||
    types.includes('proposals') && !keys?.proposals ||
    types.includes('settings') &&
      (keys?.settings ?? ['artwork.']).some((key) => key.startsWith('artwork.'))
  ) return 'all';
  const names = NAMED.flatMap((name) =>
    keys?.[name]?.length ? [[name, keys[name]]] : []
  );
  return names.length ? Object.fromEntries(names) : null;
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

/** Changes coalesce into one sequential inventory, which computes only missing
 * previews. Requests only read facts; no request starts, waits for, or owns
 * background computation. */
export function createArtworkBackground(options: {
  artwork: ArtworkService;
  store: Store;
  state: State;
  notify: Notify;
  log?: Log;
  workerUrl?: URL;
  onComputing?: () => void;
}) {
  const { artwork, store } = options;
  const host = createArtworkFactsHost(
    options.state,
    options.workerUrl,
    options.onComputing,
  );
  const log = options.log ?? scopedLog('artwork');
  let closed = false;
  /** What changed since the last look. */
  let everything = false;
  const named = new Map<keyof ArtworkNames, Set<string>>();
  let running: Promise<void> | undefined;
  const failed = (error: unknown, sourceHash?: string) => {
    if (!closed) log.event('artwork_facts_failed', { sourceHash, error });
  };
  /** The items of a page whose preview is missing. One which cannot be
   * described hides no other. */
  async function missing(
    page: ArtworkReference[],
  ): Promise<{ ref: ArtworkReference; sourceHash: string }[]> {
    try {
      const username = page[0].username ?? undefined;
      const described = await artwork.describePage(page, { username });
      return described.flatMap((item, i) =>
        item.kind === 'image' && !item.descriptor.thumbHash
          ? [{ ref: page[i], sourceHash: item.descriptor.sourceHash }]
          : []
      );
    } catch (error) {
      if (page.length === 1) {
        failed(error);
        return [];
      }
      const found = [];
      for (const ref of page) {
        if (closed) break;
        found.push(...await missing([ref]));
      }
      return found;
    }
  }
  async function compute(ref: ArtworkReference) {
    let sourceHash: string | undefined;
    try {
      const pixels = await artwork.pixels(ref, {
        username: ref.username ?? undefined,
        size: 100,
      });
      if (pixels.kind !== 'pixels' || closed) return;
      // The picture may have been replaced since it was described: the preview
      // belongs to the one which these pixels are from.
      const { descriptor } = pixels;
      if (descriptor.thumbHash) return;
      sourceHash = descriptor.sourceHash;
      const value = await host.compute(pixels);
      if (!closed) await store.artwork.savePreview(sourceHash, value);
    } catch (error) {
      failed(error, sourceHash);
    }
  }
  async function inventory() {
    while ((everything || named.size) && !closed) {
      const names = everything ? undefined : Object.fromEntries(
        [...named].map(([name, ids]) => [name, [...ids]]),
      );
      everything = false;
      named.clear();
      const seen = new Set<string>();
      for (const page of artworkPages(await store.artwork.references(names))) {
        if (closed) return;
        for (const { ref, sourceHash } of await missing(page)) {
          if (closed) return;
          if (seen.has(sourceHash)) continue;
          seen.add(sourceHash);
          await compute(ref);
        }
      }
    }
  }
  function look(changed: 'all' | ArtworkNames) {
    if (closed) return;
    if (changed === 'all') everything = true;
    else {
      for (const name of NAMED) {
        if (!changed[name]) continue;
        const ids = named.get(name) ?? new Set();
        for (const id of changed[name]) ids.add(id);
        named.set(name, ids);
      }
    }
    // One tick later: the same change is announced to several audiences at once.
    running ??= Promise.resolve().then(inventory).catch(failed).finally(() => {
      running = undefined;
      if (everything || named.size) look({});
    });
  }
  const refresh = () => look('all');
  const unsubscribe = options.notify.subscribe((types, keys) => {
    const changed = changedArtwork(types, keys);
    if (changed) look(changed);
  });
  refresh();
  return {
    refresh,
    /** Core lifecycle/test synchronization only, never used by a hat. */
    async idle() {
      while (running) await running;
    },
    async close() {
      closed = true;
      unsubscribe();
      await host.close();
      await running;
    },
  };
}
