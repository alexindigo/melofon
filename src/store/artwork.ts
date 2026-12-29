import { type Engine, esc } from './engine.ts';

export interface ArtworkPreview {
  thumbHash: string;
  dominantColor: string | null;
}

/** Disposable source facts, independent of scanner-owned catalog records. */
export interface ArtworkSourceFacts {
  sourceHash: string;
  width: number | null;
  height: number | null;
  format: string;
  byteLength: number;
}
export interface ArtworkSource {
  signature: string;
  facts: ArtworkSourceFacts | null;
}
export interface KeyedArtworkSource extends ArtworkSource {
  key: string;
}

export interface ArtworkReference {
  kind: 'song' | 'album' | 'artist' | 'playlist' | 'podcast' | 'radio';
  id: string;
  /** The owner of a playlist, who may always read it. */
  username: string | null;
}
export function createArtworkStore(engine: Engine) {
  /** Hashes without a computed preview have no entry. */
  function previews(
    sourceHashes: readonly string[],
  ): Promise<Map<string, ArtworkPreview>> {
    if (sourceHashes.length === 0) return Promise.resolve(new Map());
    return engine.exclusive(async (q) =>
      new Map(
        (await q.all<ArtworkPreview & { sourceHash: string }>(
          `SELECT source_hash AS sourceHash, thumb_hash AS thumbHash,
             dominant_color AS dominantColor
           FROM artwork_previews WHERE algorithm_version = 2
           AND source_hash IN (${sourceHashes.map(esc).join(', ')})`,
        )).map(({ sourceHash, ...preview }) => [sourceHash, preview]),
      )
    );
  }
  /** Keys which were never read have no entry. */
  function sources(
    keys: readonly string[],
  ): Promise<Map<string, ArtworkSource>> {
    if (keys.length === 0) return Promise.resolve(new Map());
    return engine.exclusive(async (q) =>
      new Map(
        (await q.all<{ key: string; signature: string; facts: string | null }>(
          `SELECT source_key AS key, signature, facts::VARCHAR AS facts
           FROM artwork_sources
           WHERE source_key IN (${keys.map(esc).join(', ')})`,
        )).map((row) => [row.key, {
          signature: row.signature,
          facts: row.facts === null ? null : JSON.parse(row.facts),
        }]),
      )
    );
  }
  return {
    previews,
    sources,
    async preview(sourceHash: string): Promise<ArtworkPreview | null> {
      return (await previews([sourceHash])).get(sourceHash) ?? null;
    },
    /** By source hash. */
    savePreviews(values: ReadonlyMap<string, ArtworkPreview>): Promise<void> {
      if (values.size === 0) return Promise.resolve();
      return engine.exclusive((q) =>
        q.run(
          `INSERT INTO artwork_previews VALUES ${
            [...values].map(([sourceHash, { thumbHash, dominantColor }]) =>
              `(${esc(sourceHash)}, 2, ${esc(thumbHash)}, ${
                dominantColor === null ? 'NULL' : esc(dominantColor)
              })`
            ).join(', ')
          }
         ON CONFLICT (source_hash) DO UPDATE SET algorithm_version = 2,
          thumb_hash = excluded.thumb_hash, dominant_color = excluded.dominant_color`,
        )
      );
    },
    async get(key: string): Promise<ArtworkSource | null> {
      return (await sources([key])).get(key) ?? null;
    },
    /** Each key once. */
    putAll(sources: readonly KeyedArtworkSource[]): Promise<void> {
      if (sources.length === 0) return Promise.resolve();
      return engine.exclusive((q) =>
        q.run(
          `INSERT INTO artwork_sources (source_key, signature, facts) VALUES ${
            sources.map(({ key, signature, facts }) =>
              `(${esc(key)}, ${esc(signature)}, ${
                facts === null ? 'NULL' : `${esc(JSON.stringify(facts))}::JSON`
              })`
            ).join(', ')
          }
        ON CONFLICT (source_key) DO UPDATE SET signature = excluded.signature, facts = excluded.facts`,
        )
      );
    },
  };
}
