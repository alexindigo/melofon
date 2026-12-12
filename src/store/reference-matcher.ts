// Semantic catalog reads for reference matching; normalization/scoring is core's.
import { type Engine, esc } from './engine.ts';
import { requireUserId } from './users.ts';
import { type LibraryFilter, libraryPredicate } from './catalog-sql.ts';

export interface MatchArtist {
  id: string;
  name: string;
  mbid: string | null;
}
export interface MatchTrack {
  id: string;
  title: string | null;
  album: string | null;
  durationMs: number | null;
}
// Catalog rebuilds remove vanished files. Also honor an explicitly absent kept
// identity, without excluding pre-identity catalog rows during an upgrade.
const present = 'COALESCE(fi.present, true)';
export function createReferenceMatcherStore(engine: Engine) {
  return {
    artistByName(name: string): Promise<string | null> {
      return engine.exclusive(async (q) =>
        (await q.all<{ id: string }>(`
        SELECT id FROM artists WHERE lower(name) = lower(${esc(name)})
        ORDER BY id LIMIT 1`))[0]?.id ?? null
      );
    },
    /** The requesting user's played-album pool, credited to the track artist. */
    localTopTracks(
      artistId: string,
      count: number,
      username: string,
      folderId?: LibraryFilter,
      exclude?: string,
    ): Promise<string[]> {
      if (!Number.isSafeInteger(count) || count < 0) {
        return Promise.reject(new RangeError('Invalid reference count'));
      }
      return engine.exclusive(async (q) => {
        const user = esc(await requireUserId(q, username));
        return (await q.all<{ id: string }>(`
        WITH song_plays AS (
          SELECT track_id, count(*) AS n, max(played_at) AS latest
          FROM listens WHERE user_id = ${user} GROUP BY track_id
        ), album_plays AS (
          SELECT f.album_id, sum(sp.n) AS n FROM files f
          JOIN song_plays sp ON sp.track_id = f.id GROUP BY f.album_id
        )
        SELECT f.id FROM files f
        LEFT JOIN file_identity fi ON fi.id = f.id
        JOIN album_plays ap ON ap.album_id = f.album_id
        LEFT JOIN song_plays sp ON sp.track_id = f.id
        WHERE ${present} AND f.artist_id = ${esc(artistId)}
          ${
          folderId === undefined
            ? ''
            : `AND ${libraryPredicate('f.library_id', folderId)}`
        }
          ${exclude === undefined ? '' : `AND f.id <> ${esc(exclude)}`}
        ORDER BY (sp.n IS NOT NULL) DESC, sp.n DESC NULLS LAST,
          sp.latest DESC NULLS LAST, ap.n DESC, f.album_id,
          coalesce(f.disc, 1), coalesce(f.track, 0), f.id LIMIT ${count}`))
          .map((row) => row.id);
      });
    },
    artists(folderId?: LibraryFilter): Promise<MatchArtist[]> {
      return engine.exclusive((q) =>
        q.all<MatchArtist>(`
        SELECT ar.id, ar.name, ar.musicbrainz_id AS mbid FROM artists ar
        WHERE EXISTS (SELECT 1 FROM files f
          LEFT JOIN file_identity fi ON fi.id = f.id
          LEFT JOIN albums al ON al.id = f.album_id
           WHERE ${present} AND (f.artist_id = ar.id OR al.album_artist_id = ar.id)
             ${
          folderId === undefined
            ? ''
            : `AND ${libraryPredicate('f.library_id', folderId)}`
        })
        ORDER BY ar.id`)
      );
    },
    tracks(query: {
      recordingMbid?: string;
      isrc?: string;
      artistIds?: string[];
      folderId?: LibraryFilter;
    }): Promise<MatchTrack[]> {
      const conditions: string[] = [];
      if (query.recordingMbid) {
        conditions.push(
          `lower(f.recording_mbid) = ${esc(query.recordingMbid.toLowerCase())}`,
        );
      }
      if (query.isrc) {
        conditions.push(`list_contains(f.isrc, ${esc(query.isrc)})`);
      }
      if (query.artistIds?.length) {
        conditions.push(
          `f.artist_id IN (${query.artistIds.map(esc).join(', ')})`,
        );
      }
      if (!conditions.length) return Promise.resolve([]);
      return engine.exclusive((q) =>
        q.all<MatchTrack>(`
        SELECT f.id, f.title, al.name AS album, f.duration_ms AS "durationMs"
        FROM files f LEFT JOIN albums al ON al.id = f.album_id
        LEFT JOIN file_identity fi ON fi.id = f.id
        WHERE ${present} AND (${conditions.join(' OR ')})
          ${
          query.folderId === undefined
            ? ''
            : `AND ${libraryPredicate('f.library_id', query.folderId)}`
        }
        ORDER BY f.id`)
      );
    },
    /** Shared presence/library admission, including radio seeds before sampling. */
    eligibleTracks(ids: string[], folderId?: LibraryFilter): Promise<string[]> {
      if (!ids.length) return Promise.resolve([]);
      return engine.exclusive(async (q) =>
        (await q.all<{ id: string }>(`
        SELECT f.id FROM files f LEFT JOIN file_identity fi ON fi.id = f.id
        WHERE ${present} AND f.id IN (${ids.map(esc).join(', ')})
          ${
          folderId === undefined
            ? ''
            : `AND ${libraryPredicate('f.library_id', folderId)}`
        }
        ORDER BY f.id`)).map((row) => row.id)
      );
    },
    genreTracks(
      seedId: string,
      count: number,
      folderId?: LibraryFilter,
    ): Promise<string[]> {
      if (!Number.isSafeInteger(count) || count < 0) {
        return Promise.reject(new RangeError('Invalid reference count'));
      }
      return engine.exclusive(async (q) =>
        (await q.all<{ id: string }>(`
        SELECT f.id FROM files f LEFT JOIN file_identity fi ON fi.id = f.id
        WHERE ${present} AND f.id <> ${esc(seedId)}
          ${
          folderId === undefined
            ? ''
            : `AND ${libraryPredicate('f.library_id', folderId)}`
        }
          AND EXISTS (
          SELECT 1 FROM files seed LEFT JOIN file_identity si ON si.id = seed.id
          WHERE seed.id = ${esc(seedId)} AND COALESCE(si.present, true)
            AND list_has_any(f.genres, seed.genres))
        ORDER BY random() LIMIT ${count}`)).map((row) => row.id)
      );
    },
  };
}
