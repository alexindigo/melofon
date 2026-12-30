// Which pictures still have to be looked at. Every reason is recorded in the
// slot of its cause, or found by comparing what a picture depends on with what
// it was. An item leaves the list once it was looked at, so a stop at any time
// loses nothing.
import { dirname } from 'node:path';
import { createAnnouncer } from './announcer.ts';
import type { ArtworkReference } from './artwork.ts';
import type { CatalogChanges } from './catalog-changes.ts';
import { followCatalog, missedCatalogWrites } from './catalog-revision.ts';
import { atomic, type Engine, esc, type Queries } from './engine.ts';
import { idSet } from './row-sets.ts';

/** In the order in which they are looked at. A collage comes after its covers. */
const ITEMS = [
  ['album', 'albums'],
  ['artist', 'artists'],
  ['song', 'files'],
  ['podcast', 'podcast_channels'],
  ['radio', 'radio_stations'],
  ['playlist', 'playlists'],
] as const;
type Kind = ArtworkReference['kind'];

/** Items read at once. Whatever is recorded later is not part of it. */
export interface ArtworkLooks {
  refs: ArtworkReference[];
  upTo: number;
}
export interface OpenArtwork {
  /** Whether something can be looked at now. */
  due: boolean;
  /** When something which failed is tried again. */
  nextMs: number | null;
  /** Libraries whose return is waited for. */
  libraries: string[];
}

const look = (kind: Kind, selected: string) =>
  `INSERT INTO artwork_looks (kind, id)
  SELECT ${esc(kind)}, id FROM (${selected}) items(id)`;
const keys = (refs: readonly { kind: string; id: string }[]) =>
  idSet(refs.map(({ kind, id }) => `${kind}:${id}`));

/** Proposed covers which may be shown. */
const proposed = `kind = 'cover' AND (
  state = 'open' AND confidence = 'strong' OR
  state IN ('accepted', 'edited') AND entity_type = 'artist')`;

/** What the pictures depend on whose changes no scan reports: a cover which is
 * only proposed, and everything besides songs, albums and artists. A podcast's
 * cover keeps its path when it is replaced. Only one of the artists who claim
 * the same photo shows it. */
const dependencies =
  `SELECT 'playlist' AS kind, id, changed_at::VARCHAR AS facts FROM playlists
  UNION ALL SELECT 'radio', id, to_json([name, stream_url, uploaded_artwork,
    stream_artwork])::VARCHAR FROM radio_stations
  UNION ALL SELECT 'podcast', id, to_json([image_path, image_source_url,
    last_refresh_ms::VARCHAR])::VARCHAR FROM podcast_channels
  UNION ALL SELECT entity_type, entity_id, CASE entity_type
    WHEN 'artist' THEN image_hash || ' ' || string_agg(
      CASE WHEN decided THEN '+' ELSE '' END || entity_id, ' '
      ORDER BY entity_id) OVER (PARTITION BY entity_type, image_hash)
    ELSE image_hash END FROM (
      SELECT entity_type, entity_id, bool_or(state <> 'open') AS decided,
        arg_max(image_hash,
          (state <> 'open', coalesce(decided_at, found_at), seq)) AS image_hash
      FROM candidates WHERE ${proposed} GROUP BY ALL)`;

type Told<Args extends unknown[]> = (...args: Args) => Promise<void>;
/** Tells both the same, whatever that is. The first one decides what that can
 * be, so nothing which it is told can get lost on the way. */
export const inTurn =
  <Args extends unknown[]>(first: Told<Args>, second: Told<Args>): Told<Args> =>
  async (...args) => {
    await first(...args);
    await second(...args);
  };

export function createArtworkLooksStore(engine: Engine) {
  const looks = createAnnouncer();
  /** The collages which may show one of these albums. */
  const lookAtPlaylistsOf = (q: Queries, albums: readonly string[]) =>
    q.run(look(
      'playlist',
      `SELECT DISTINCT t.playlist_id FROM playlist_tracks t
      JOIN files f ON f.id = t.track_id WHERE f.album_id IN (${idSet(albums)})`,
    ));
  /** These items changed, in the caller's slot and transaction. A scan names
   * the table of what it has `read`, and tells of its end itself. */
  async function lookAtIn(
    q: Queries,
    { songs = [], albums = [], artists = [] }: Partial<CatalogChanges>,
    read?: string,
  ): Promise<void> {
    if (read === undefined && songs.length + albums.length + artists.length) {
      looks.announce(q);
    }
    for (
      const [kind, ids] of [
        ['album', albums],
        ['artist', artists],
        ['song', songs],
      ] as const
    ) if (ids.length) await q.run(look(kind, idSet(ids)));
    if (albums.length) await lookAtPlaylistsOf(q, albums);
  }
  async function lookAtEverything(
    q: Queries,
    rules: string,
  ) {
    await q.run('DELETE FROM artwork_looks');
    await q.run(
      `INSERT INTO artwork_looks (kind, id) ${
        ITEMS.map(([kind, table]) => `SELECT ${esc(kind)}, id FROM ${table}`)
          .join(' UNION ALL ')
      }`,
    );
    await q.run('DELETE FROM artwork_looked');
    await q.run(`INSERT INTO artwork_looked ${dependencies}
      UNION ALL SELECT 'everything', '', ${esc(rules)}`);
    await followCatalog(q, 'artwork');
  }
  return {
    lookAtIn,
    /** Called whenever somebody other than a scan had a reason. */
    onLook: looks.listen,
    /** A picture was saved for this album or artist, in its folder and for an
     * album in its songs. The next scan would find the same. */
    lookAtSaved(type: 'album' | 'artist', id: string): Promise<void> {
      return atomic(engine, async (q) => {
        if (type === 'artist') return await lookAtIn(q, { artists: [id] });
        const songs = await q.all<{ id: string; artist: string | null }>(
          `SELECT f.id, unnest([f.artist_id, al.album_artist_id]) AS artist
          FROM files f JOIN albums al ON al.id = f.album_id
          WHERE f.album_id = ${esc(id)}`,
        );
        await lookAtIn(q, {
          albums: [id],
          songs: [...new Set(songs.map((song) => song.id))],
          artists: [...new Set(songs.flatMap((song) => song.artist ?? []))],
        });
      });
    },
    /** Picture files which the catalog is about to remember without a scan. The
     * next one will not report those which none has seen, since it knows them
     * by then. Whatever lies below their folders may show them. */
    lookAtUnseenPictures(files: readonly { path: string }[]): Promise<void> {
      if (!files.length) return Promise.resolve();
      return atomic(engine, async (q) => {
        const unseen = await q.all<{ path: string }>(
          `SELECT path FROM (${idSet(files.map(({ path }) => path))}) t(path)
          EXCEPT SELECT rtrim(l.path, '/') || '/' || p.rel_path
          FROM catalog_pictures p JOIN libraries l ON l.id = p.library_id`,
        );
        if (!unseen.length) return;
        const folders = [...new Set(unseen.map(({ path }) => dirname(path)))];
        const items = await q.all<{ album: string; artist: string | null }>(
          `SELECT DISTINCT f.album_id AS album,
            unnest([f.artist_id, al.album_artist_id]) AS artist
          FROM files f JOIN albums al ON al.id = f.album_id
          JOIN (${idSet(folders)}) t(folder)
            ON starts_with(f.path, folder || '/')`,
        );
        await lookAtIn(q, {
          albums: [...new Set(items.map((row) => row.album))],
          artists: [...new Set(items.flatMap((row) => row.artist ?? []))],
        });
      });
    },
    /** What failed or waits may be tried again at once. */
    async retryIn(q: Queries): Promise<void> {
      await q.run(`UPDATE artwork_looks SET not_before = NULL, library = NULL
        WHERE not_before IS NOT NULL OR library IS NOT NULL`);
    },
    retry(): Promise<void> {
      return engine.exclusive((q) => this.retryIn(q));
    },
    /** Records what else changed since the last time. Everything does under
     * other rules, or when a release wrote the catalog which records nothing. */
    record(rules: string): Promise<void> {
      return engine.exclusive(async (q) => {
        const [{ known }] = await q.all<{ known: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM artwork_looked WHERE kind = 'everything'
            AND facts = ${esc(rules)}) AS known`,
        );
        const everything = !known || await missedCatalogWrites(q, 'artwork');
        const changed = everything ? [] : await q.all<
          { kind: Kind; id: string; facts: string | null }
        >(`SELECT coalesce(now.kind, before.kind) AS kind,
            coalesce(now.id, before.id) AS id, now.facts
          FROM (${dependencies}) now FULL JOIN (
            SELECT * FROM artwork_looked WHERE kind <> 'everything') before
          ON now.kind = before.kind AND now.id = before.id
          WHERE now.facts IS DISTINCT FROM before.facts`);
        if (!everything && !changed.length) return;
        await q.run('BEGIN TRANSACTION');
        try {
          if (everything) await lookAtEverything(q, rules);
          else {
            await q.run(`DELETE FROM artwork_looked
              WHERE kind || ':' || id IN (${keys(changed)})`);
            const here = changed.filter((row) => row.facts !== null);
            if (here.length) {
              await q.run(
                `INSERT INTO artwork_looked VALUES ${
                  here.map(({ kind, id, facts }) =>
                    `(${esc(kind)}, ${esc(id)}, ${esc(facts!)})`
                  ).join(', ')
                }`,
              );
            }
            // Without its proposal an item shows another picture, but one which
            // is gone shows none.
            const shown = changed.filter(({ kind, facts }) =>
              facts !== null || kind === 'album' || kind === 'artist'
            );
            if (shown.length) {
              await q.run(
                `INSERT INTO artwork_looks (kind, id) VALUES ${
                  shown.map(({ kind, id }) => `(${esc(kind)}, ${esc(id)})`)
                    .join(', ')
                }`,
              );
            }
            const albums = changed.filter((row) => row.kind === 'album');
            if (albums.length) {
              await lookAtPlaylistsOf(q, albums.map((row) => row.id));
            }
          }
          await q.run('COMMIT');
        } catch (error) {
          await q.run('ROLLBACK');
          throw error;
        }
      });
    },
    open(nowMs: number): Promise<OpenArtwork> {
      return engine.exclusive(async (q) => {
        const [row] = await q.all<OpenArtwork>(`SELECT
          coalesce(bool_or(coalesce(not_before <= ${nowMs}, library IS NULL)),
            false) AS due,
          min(not_before) FILTER (WHERE not_before > ${nowMs}) AS "nextMs",
          coalesce(list(DISTINCT library) FILTER (WHERE library IS NOT NULL), [])
            AS libraries
          FROM artwork_looks`);
        return row;
      });
    },
    /** The items which can be looked at now, with the owner of a playlist. */
    due(nowMs: number, limit: number): Promise<ArtworkLooks> {
      return engine.exclusive(async (q) => {
        const rows = await q.all<ArtworkReference & { last: number }>(
          `SELECT l.kind, l.id, any_value(u.name) AS username, max(l.seq) AS last
          FROM artwork_looks l
          LEFT JOIN playlists p ON l.kind = 'playlist' AND p.id = l.id
          LEFT JOIN users u ON u.id = p.user_id
          WHERE coalesce(l.not_before <= ${nowMs}, l.library IS NULL)
          GROUP BY l.kind, l.id
          ORDER BY list_position([${
            ITEMS.map(([kind]) => esc(kind)).join(', ')
          }], l.kind), min(l.seq) LIMIT ${limit}`,
        );
        return {
          refs: rows.map(({ last: _last, ...ref }) => ref),
          upTo: Math.max(0, ...rows.map((row) => row.last)),
        };
      });
    },
    /** These items were looked at. Some could not be finished: they are tried
     * again then, or as soon as the library is back. */
    finish(
      refs: readonly ArtworkReference[],
      upTo: number,
      unfinished: readonly ArtworkReference[],
      again: { notBeforeMs: number; library: string | null },
    ): Promise<void> {
      return atomic(engine, async (q) => {
        await q.run(`DELETE FROM artwork_looks WHERE seq <= ${upTo}
          AND kind || ':' || id IN (${keys(refs)})`);
        if (!unfinished.length) return;
        await q.run(`INSERT INTO artwork_looks (kind, id, not_before, library)
          VALUES ${
          unfinished.map(({ kind, id }) =>
            `(${esc(kind)}, ${esc(id)}, ${again.notBeforeMs}, ${
              again.library === null ? 'NULL' : esc(again.library)
            })`
          ).join(', ')
        }`);
      });
    },
    /** The songs and albums of these libraries wait until they are back, and
     * whatever waited for another one does not any more. */
    waitFor(away: readonly string[]): Promise<void> {
      return atomic(engine, async (q) => {
        await q.run(`UPDATE artwork_looks SET library = NULL, not_before = NULL
          WHERE library IS NOT NULL AND library NOT IN (${idSet(away)})`);
        for (const [kind, table] of [['song', 'files'], ['album', 'albums']]) {
          if (!away.length) break;
          await q.run(`UPDATE artwork_looks SET library = items.library_id,
              not_before = NULL
            FROM ${table} items WHERE artwork_looks.kind = ${esc(kind)}
              AND items.id = artwork_looks.id
              AND items.library_id IN (${idSet(away)})`);
        }
      });
    },
  };
}
