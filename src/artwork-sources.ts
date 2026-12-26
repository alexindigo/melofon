// Artwork owns reusable source facts; selection/authorization stays with each owner.
import { stat } from 'node:fs/promises';
import { imageHash } from './images.ts';
import { imageHeader } from './image-header.ts';
import type { Store } from './store/index.ts';
import type { ArtworkSource, ArtworkSourceFacts } from './store/artwork.ts';
import type { createArtworkCache } from './artwork-cache.ts';

export interface ArtworkImage {
  bytes: Uint8Array;
  format: string;
  facts?: ArtworkSourceFacts;
}
/** Source facts for one reply, read in sets instead of one by one. */
export interface ArtworkSourcePage {
  read: ReadArtworkSource;
  /** Looks these files up together. Others are looked up when they are read. */
  know(kind: string, paths: readonly string[]): Promise<void>;
  /** Whether a known file had a picture when it was last read. */
  hasImage(kind: string, path: string): boolean;
}
export type ReadArtworkSource = (
  path: string,
  kind: string,
  load: () => Promise<ArtworkImage | null>,
) => Promise<ArtworkImage | null>;

async function signature(path: string, wait = true): Promise<string | null> {
  try {
    let s = await stat(path, { bigint: true });
    // Deno 2.9.6 truncates ctime to seconds, including Node's ctimeNs shim.
    // Close that observation window before trusting a signature. Otherwise an
    // in-place same-size edit restoring mtime could alias the previous content.
    const settle = Number(s.ctimeMs) + 1000 - Date.now();
    if (wait && settle > 0 && settle <= 1000) {
      await new Promise((resolve) => setTimeout(resolve, settle));
      s = await stat(path, { bigint: true });
    }
    if (Number(s.ctimeMs) + 1000 > Date.now()) return null;
    return s.isFile()
      ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
      : null;
  } catch {
    return null;
  }
}

export function createArtworkSources(
  store: Store['artwork'] | undefined,
  cache: ReturnType<typeof createArtworkCache>,
  limit: () => Promise<number>,
) {
  async function load(
    key: string,
    stamp: string | null,
    read: () => Promise<ArtworkImage | null>,
    valid: () => Promise<boolean>,
    cacheMissing = true,
    recall = (key: string) => store?.get(key),
    budget = limit,
  ): Promise<ArtworkImage | null> {
    const previous = stamp === null ? null : await recall(key);
    if (previous && previous.signature === stamp) {
      if (!previous.facts) {
        if (await valid()) return null;
      } else {
        const bytes = await cache.get(
          `${previous.facts.sourceHash}.png`,
          await budget(),
        );
        if (
          bytes && bytes.length === previous.facts.byteLength && await valid()
        ) {
          return {
            bytes,
            format: previous.facts.format,
            facts: previous.facts,
          };
        }
      }
    }
    const image = await read();
    const header = image && imageHeader(image.bytes);
    const facts = image
      ? {
        sourceHash: await imageHash(image.bytes),
        width: header?.width ?? null,
        height: header?.height ?? null,
        format: image.format,
        byteLength: image.bytes.length,
      }
      : null;
    // Never bind a read racing a replacement to the replacement's stat signature.
    if (store && stamp !== null && (image || cacheMissing) && await valid()) {
      if (image && facts) {
        await cache.put(`${facts.sourceHash}.png`, image.bytes, await budget());
      }
      await store.put(key, stamp, facts);
    }
    return image && { ...image, facts: facts! };
  }
  function file(
    maxBytes: number,
    recall?: Parameters<typeof load>[5],
    budget?: typeof limit,
  ): ReadArtworkSource {
    return async (path, kind, read) => {
      if (!store) {
        return await load('', null, read, () => Promise.resolve(false));
      }
      const before = await signature(path);
      return await load(
        `${kind}:${path}`,
        before === null ? null : `${maxBytes}:${before}`,
        read,
        async () => before === await signature(path),
        true,
        recall,
        budget,
      );
    };
  }
  return {
    cachedFile(maxBytes: number): ReadArtworkSource {
      return async (path, kind) => {
        if (!store) return null;
        const before = await signature(path, false);
        if (before === null) return null;
        const prior = await store.get(`${kind}:${path}`);
        if (prior?.signature !== `${maxBytes}:${before}` || !prior.facts) {
          return null;
        }
        const facts = prior.facts;
        const bytes = await cache.get(`${facts.sourceHash}.png`, await limit());
        return bytes?.length === facts.byteLength &&
            before === await signature(path, false)
          ? { bytes, format: facts.format, facts }
          : null;
      };
    },
    file: (maxBytes: number) => file(maxBytes),
    page(maxBytes: number): ArtworkSourcePage {
      const known = new Map<string, ArtworkSource | null>();
      let bytes: Promise<number> | undefined;
      return {
        read: file(
          maxBytes,
          (key) => {
            const source = known.get(key);
            return source === undefined
              ? store?.get(key)
              : Promise.resolve(source);
          },
          () => bytes ??= limit(),
        ),
        async know(kind, paths) {
          const keys = [...new Set(paths)].map((path) => `${kind}:${path}`);
          const rows = await store?.sources(keys);
          for (const key of keys) known.set(key, rows?.get(key) ?? null);
        },
        hasImage: (kind, path) => !!known.get(`${kind}:${path}`)?.facts,
      };
    },
    generated(
      key: string,
      stamp: string,
      read: () => Promise<ArtworkImage | null>,
    ) {
      return load(key, stamp, read, () => Promise.resolve(true), false);
    },
  };
}
