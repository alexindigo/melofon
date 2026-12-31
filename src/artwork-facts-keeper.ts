// Facts of pictures which were answered already and are stored afterwards.
import type { Store } from './store/index.ts';
import type { ArtworkSource, KeyedArtworkSource } from './store/artwork.ts';

export interface KeptFacts {
  source: KeyedArtworkSource;
  /** Settles once they are stored, or could not be. */
  stored: Promise<void>;
}
/** What is kept, or was stored since this began. Whoever asks the store holds
 * one meanwhile: the answer may be older than a save which is through by then,
 * and `find` has forgotten that one. */
export interface FactsSince extends Disposable {
  latest(key: string): ArtworkSource | undefined;
}
interface Kept extends KeptFacts {
  isNew: boolean;
  settle: PromiseWithResolvers<void>;
}

/** One write at a time. Of each picture at most one save waits, with what was
 * read last. Until a save is through, `find` tells what is in it; one that
 * failed is forgotten, so that the file is read again. */
export function createFactsKeeper(
  store: Pick<Store['artwork'], 'putAll'>,
  /** Told of new pictures once their facts are stored. */
  onNew: (key: string) => void,
  onFailure: (error: unknown) => void,
) {
  let waiting = new Map<string, Kept>();
  let storing = new Map<string, Kept>();
  let running: Promise<void> | undefined;
  const followers = new Set<Map<string, ArtworkSource>>();
  const find = (key: string): KeptFacts | undefined =>
    waiting.get(key) ?? storing.get(key);

  async function storeAll(): Promise<void> {
    while (waiting.size) {
      storing = waiting;
      waiting = new Map();
      const batch = [...storing.values()];
      let failure: { error: unknown } | undefined;
      try {
        await store.putAll(batch.map(({ source }) => source));
        for (const stored of followers) {
          for (const { source } of batch) stored.set(source.key, source);
        }
      } catch (error) {
        failure = { error };
        onFailure(error);
      }
      storing = new Map();
      for (const { source, isNew, settle } of batch) {
        if (failure) settle.reject(failure.error);
        else {
          if (isNew) onNew(source.key);
          settle.resolve();
        }
      }
    }
  }
  /** Stores what was noted. Several pictures of one page go together. */
  function start(): Promise<void> {
    return running ??= storeAll().finally(() => {
      running = undefined;
      if (waiting.size) void start();
    });
  }
  return {
    find,
    since(): FactsSince {
      const stored = new Map<string, ArtworkSource>();
      followers.add(stored);
      return {
        latest: (key) => find(key)?.source ?? stored.get(key),
        [Symbol.dispose]: () => void followers.delete(stored),
      };
    },
    note(source: KeyedArtworkSource, isNew: boolean): KeptFacts {
      const before = waiting.get(source.key);
      const settle = before?.settle ?? Promise.withResolvers<void>();
      settle.promise.catch(() => {}); // Hardly anybody waits for it.
      const kept: Kept = {
        source,
        isNew: isNew || before?.isNew === true,
        settle,
        stored: settle.promise,
      };
      waiting.set(source.key, kept);
      return kept;
    },
    start,
    async idle(): Promise<void> {
      while (running || waiting.size) await start();
    },
  };
}
