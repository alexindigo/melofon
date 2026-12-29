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
/** Items by the names which change events use. A proposal stands for the album
 * or artist whose cover it is; other proposals stand for nothing. */
export type ArtworkNames = Partial<
  Record<'playlists' | 'radioStations' | 'podcasts' | 'proposals', string[]>
>;

/** The condition for named items on the columns `kind` and `id`. */
export function namedReferences(names: ArtworkNames): string {
  const list = (ids: string[]) => ids.map(esc).join(', ');
  const terms = ([
    ['playlist', names.playlists],
    ['radio', names.radioStations],
    ['podcast', names.podcasts],
  ] as const).flatMap(([kind, ids]) =>
    ids?.length ? [`(kind = '${kind}' AND id IN (${list(ids)}))`] : []
  );
  if (names.proposals?.length) {
    terms.push(`EXISTS (SELECT 1 FROM candidates c WHERE c.kind = 'cover'
      AND c.entity_type = r.kind AND c.entity_id = r.id
      AND c.id IN (${list(names.proposals)}))`);
  }
  return terms.join(' OR ') || 'false';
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
    savePreview(sourceHash: string, value: ArtworkPreview): Promise<void> {
      return engine.exclusive((q) =>
        q.run(
          `INSERT INTO artwork_previews VALUES (${esc(sourceHash)}, 2,
          ${esc(value.thumbHash)}, ${
            value.dominantColor === null ? 'NULL' : esc(value.dominantColor)
          })
         ON CONFLICT (source_hash) DO UPDATE SET algorithm_version = 2,
          thumb_hash = excluded.thumb_hash, dominant_color = excluded.dominant_color`,
        )
      );
    },
    /** Internal discovery inventory, including private playlists under their
     * owner: everything, or only those of the named items which still exist. */
    references(names?: ArtworkNames): Promise<ArtworkReference[]> {
      const everything =
        `SELECT 'song' AS kind, id, NULL::VARCHAR AS username FROM files
         UNION ALL SELECT 'album', id, NULL FROM albums
         UNION ALL SELECT 'artist', id, NULL FROM artists
         UNION ALL SELECT 'radio', id, NULL FROM radio_stations
         UNION ALL SELECT 'podcast', id, NULL FROM podcast_channels
         UNION ALL SELECT 'playlist', p.id, u.name FROM playlists p
           JOIN users u ON u.id = p.user_id`;
      return engine.exclusive((q) =>
        q.all(
          names
            ? `SELECT * FROM (${everything}) r WHERE ${namedReferences(names)}`
            : everything,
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
