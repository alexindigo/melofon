// Artwork owns reusable source facts; selection/authorization stays with each owner.
import { stat } from 'node:fs/promises';
import { imageHash } from './images.ts';
import { imageHeader } from './image-header.ts';
import type { Store } from './store/index.ts';
import type { ArtworkSource, ArtworkSourceFacts } from './store/artwork.ts';
import type { createArtworkCache } from './artwork-cache.ts';
import { createFactsKeeper, type KeptFacts } from './artwork-facts-keeper.ts';
import { isLibraryStopped, libraryCall } from './library-files.ts';

export interface ArtworkImage {
  bytes: Uint8Array;
  format: string;
  facts?: ArtworkSourceFacts;
}
/** What is known about a picture, without its bytes. */
export interface DescribedImage {
  format: string;
  facts: ArtworkSourceFacts;
}
export type ReadArtworkSource<T = ArtworkImage> = (
  path: string,
  kind: string,
  load: () => Promise<ArtworkImage | null>,
) => Promise<T | null>;
/** Reads the image itself, without a cache or stored facts. */
export const readDirect: ReadArtworkSource = (_path, _kind, load) => load();
/** Reads sources either as whole images or as descriptions only. */
export interface ArtworkReader<T extends DescribedImage> {
  file: ReadArtworkSource<T>;
  generated(
    key: string,
    stamp: string,
    read: () => Promise<ArtworkImage | null>,
  ): Promise<T | null>;
  /** An image which its owner has already read. */
  held(image: ArtworkImage): Promise<T>;
  /** Something could not be read, so that this may not be the picture. */
  uncertain(key: string): void;
}
/** Source facts for one reply, read in sets instead of one by one. */
export interface ArtworkSourcePage extends Disposable {
  reader: ArtworkReader<DescribedImage>;
  /** The images themselves, from the same facts. */
  images: ArtworkReader<ArtworkImage & DescribedImage>;
  /** Looks these files or generated images up together. Others are looked up
   * when they are read. */
  know(kind: string, names: readonly string[]): Promise<void>;
  /** The description of a known generated image, if it was made for this
   * stamp. */
  generatedBefore(key: string, stamp: string): DescribedImage | null;
  /** Whether a known file had a picture when it was last read. */
  hasImage(kind: string, path: string): boolean;
  /** Whether nothing certain is known about this source: it could not be read,
   * or changed meanwhile. */
  uncertain(key: string): boolean;
  /** Stores the facts of everything which was read for the first time. Settles
   * once all facts are stored which this page relies on. */
  save(): Promise<void>;
}

async function sourceFacts(image: ArtworkImage): Promise<ArtworkSourceFacts> {
  const header = imageHeader(image.bytes);
  return {
    sourceHash: await imageHash(image.bytes),
    width: header?.width ?? null,
    height: header?.height ?? null,
    format: image.format,
    byteLength: image.bytes.length,
  };
}

async function signature(path: string, wait = true): Promise<string | null> {
  const look = () => libraryCall(path, () => stat(path, { bigint: true }));
  try {
    let s = await look();
    // Deno 2.9.6 truncates ctime to seconds, including Node's ctimeNs shim.
    // Close that observation window before trusting a signature. Otherwise an
    // in-place same-size edit restoring mtime could alias the previous content.
    const settle = Number(s.ctimeMs) + 1000 - Date.now();
    if (wait && settle > 0 && settle <= 1000) {
      await new Promise((resolve) => setTimeout(resolve, settle));
      s = await look();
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
  /** Told of every new picture which was generated, once its facts are kept. */
  generated: (key: string) => void = () => {},
  onFailure: (error: unknown) => void = () => {},
) {
  const keeper = store && createFactsKeeper(store, generated, onFailure);
  interface Acquired {
    image: ArtworkImage | null;
    facts: ArtworkSourceFacts | null;
    /** Missing if nothing certain is known. */
    kept?: KeptFacts;
  }
  /** Files and drawings which are being read. Whoever wants the same joins. */
  const acquiring = new Map<string, Promise<Acquired>>();
  /** What a caller gets: from stored facts, or from an image just read. */
  interface Form<T> {
    known(facts: ArtworkSourceFacts): Promise<T | null>;
    fresh(image: ArtworkImage, facts: ArtworkSourceFacts): T;
  }
  const whole: Form<ArtworkImage & DescribedImage> = {
    async known(facts) {
      const bytes = await cache.get(`${facts.sourceHash}.png`, await limit());
      return bytes?.length === facts.byteLength
        ? { bytes, format: facts.format, facts }
        : null;
    },
    fresh: ({ bytes, format }, facts) => ({ bytes, format, facts }),
  };
  const described: Form<DescribedImage> = {
    known: (facts) => Promise.resolve({ format: facts.format, facts }),
    fresh: ({ format }, facts) => ({ format, facts }),
  };
  type Recall = (
    key: string,
  ) => Promise<ArtworkSource | null> | undefined;
  /** Facts which are used before they are stored. */
  type Rely = (kept: KeptFacts) => void;
  type Uncertain = (key: string) => void;
  async function acquire(
    key: string,
    stamp: string | null,
    read: () => Promise<ArtworkImage | null>,
    valid: () => Promise<boolean>,
    isGenerated: boolean,
    isNew: boolean,
  ): Promise<Acquired> {
    const image = await read();
    const facts = image && await sourceFacts(image);
    // Never bind a read racing a replacement to the replacement's stat signature.
    // Nor keep what a stop made of the covers that had answered until then. All
    // that is stored about a picture comes through here.
    if (
      !keeper || stamp === null || !image && isGenerated || !await valid() ||
      isLibraryStopped()
    ) return { image, facts };
    if (image && facts) {
      await cache.put(`${facts.sourceHash}.png`, image.bytes, await limit());
    }
    const kept = keeper.note({ key, signature: stamp, facts }, isNew);
    return { image, facts, kept };
  }
  async function load<T>(
    form: Form<T>,
    key: string,
    stamp: string | null,
    read: () => Promise<ArtworkImage | null>,
    valid: () => Promise<boolean>,
    isGenerated: boolean,
    recall: Recall,
    rely: Rely,
    uncertain: Uncertain,
  ): Promise<T | null> {
    using since = keeper?.since();
    let previous = stamp === null ? null : since?.latest(key);
    if (previous === undefined) {
      const row = await recall(key);
      previous = since?.latest(key) ?? row;
    }
    // Nothing is awaited from here on until it is clear that nobody else reads
    // the same.
    if (previous && previous.signature === stamp) {
      const unsaved = keeper?.find(key);
      const known = previous.facts && await form.known(previous.facts);
      if ((known || !previous.facts) && await valid()) {
        if (unsaved) rely(unsaved);
        return known;
      }
    }
    // One which only fell out of the cache is not a new picture.
    const isNew = isGenerated && previous?.signature !== stamp;
    const id = stamp === null ? null : JSON.stringify([key, stamp]);
    const joined = id === null ? undefined : acquiring.get(id);
    const acquired = joined ??
      acquire(key, stamp, read, valid, isGenerated, isNew);
    if (id !== null && !joined) {
      acquiring.set(id, acquired);
      const done = () => void acquiring.delete(id);
      acquired.then(done, done);
    }
    const { image, facts, kept } = await acquired;
    if (kept) rely(kept);
    else uncertain(key);
    // Everybody owns the bytes which they get.
    return image && form.fresh(
      joined ? { ...image, bytes: image.bytes.slice() } : image,
      facts!,
    );
  }
  function reader<T extends DescribedImage>(
    form: Form<T>,
    maxBytes: number,
    recall: Recall = (key) => store?.get(key),
    rely: Rely = () => void keeper?.start(),
    uncertain: Uncertain = () => {},
  ): ArtworkReader<T> {
    /** Whatever fails, nothing certain is known about this source then. */
    const orUncertain = (key: string, loaded: Promise<T | null>) =>
      loaded.catch((error) => {
        uncertain(key);
        throw error;
      });
    return {
      async file(path, kind, read) {
        const before = store ? await signature(path) : null;
        const key = `${kind}:${path}`;
        const loaded = load(
          form,
          key,
          before === null ? null : `${maxBytes}:${before}`,
          read,
          async () => before === await signature(path),
          false,
          recall,
          rely,
          uncertain,
        );
        return await orUncertain(key, loaded);
      },
      generated: (key, stamp, read) =>
        orUncertain(
          key,
          load(
            form,
            key,
            stamp,
            read,
            () => Promise.resolve(true),
            true,
            recall,
            rely,
            uncertain,
          ),
        ),
      held: async (image) => form.fresh(image, await sourceFacts(image)),
      uncertain,
    };
  }
  return {
    cachedFile(
      maxBytes: number,
    ): ReadArtworkSource<ArtworkImage & DescribedImage> {
      return async (path, kind) => {
        if (!store) return null;
        const before = await signature(path, false);
        if (before === null) return null;
        const key = `${kind}:${path}`;
        using since = keeper?.since();
        const row = since?.latest(key) ?? await store.get(key);
        const prior = since?.latest(key) ?? row;
        if (prior?.signature !== `${maxBytes}:${before}` || !prior.facts) {
          return null;
        }
        const image = await whole.known(prior.facts);
        return before === await signature(path, false) ? image : null;
      };
    },
    /** `rely` is told of what is used before it is stored. */
    images: (
      maxBytes: number,
      uncertain?: Uncertain,
      rely?: (stored: Promise<void>) => void,
    ) =>
      reader(
        whole,
        maxBytes,
        undefined,
        (kept) => {
          void keeper?.start();
          rely?.(kept.stored);
        },
        uncertain,
      ),
    descriptions: (maxBytes: number, uncertain?: Uncertain) =>
      reader(described, maxBytes, undefined, undefined, uncertain),
    page(maxBytes: number): ArtworkSourcePage {
      const known = new Map<string, ArtworkSource | null>();
      const files = new Map<string, Promise<DescribedImage | null>>();
      const relied = new Set<Promise<void>>();
      const doubtful = new Set<string>();
      const since = keeper?.since();
      const latest = (key: string) => since?.latest(key) ?? known.get(key);
      const rely: Rely = ({ source, stored }) => {
        known.set(source.key, source);
        relied.add(stored);
      };
      const from = <T extends DescribedImage>(form: Form<T>) =>
        reader(
          form,
          maxBytes,
          (key) => {
            const source = latest(key);
            return source === undefined
              ? store?.get(key)
              : Promise.resolve(source);
          },
          rely,
          (key) => {
            doubtful.add(key);
          },
        );
      const each = from(described);
      return {
        reader: {
          ...each,
          // The songs of an album ask for the same cover at the same time.
          file(path, kind, read) {
            const key = `${kind}:${path}`;
            const image = files.get(key) ?? each.file(path, kind, read);
            files.set(key, image);
            return image;
          },
        },
        images: from(whole),
        generatedBefore(key, stamp) {
          const unsaved = keeper?.find(key);
          const source = latest(key);
          if (source?.signature !== stamp || !source.facts) return null;
          if (unsaved) rely(unsaved);
          return { format: source.facts.format, facts: source.facts };
        },
        async know(kind, names) {
          const keys = [...new Set(names)].map((name) => `${kind}:${name}`);
          const rows = await store?.sources(keys);
          for (const key of keys) known.set(key, rows?.get(key) ?? null);
        },
        hasImage: (kind, path) => !!latest(`${kind}:${path}`)?.facts,
        uncertain: (key) => doubtful.has(key),
        async save() {
          void keeper?.start();
          await Promise.all(relied);
        },
        [Symbol.dispose]: () => since?.[Symbol.dispose](),
      };
    },
    /** Until everything is stored which was answered. */
    idle: async () => await keeper?.idle(),
  };
}
