// What a write of the catalog changed. The helpers share the caller's slot and
// transaction, so whatever depends on a change can be recorded together with it.
import { dirname } from 'node:path';
import { covered, type ScanCoverage } from '../scan-scope.ts';
import type { Queries } from './engine.ts';
import { rowSets } from './row-sets.ts';

/** New, changed and removed items, each once and in no particular order. */
export interface CatalogChanges {
  /** Songs with other facts, also when only the name of their album or the
   * MusicBrainz ID of their artist is another. */
  songs: string[];
  /** Also albums of these songs, and albums with other cover files. */
  albums: string[];
  /** Also the artists of these songs and albums, and those with other
   * picture files. */
  artists: string[];
}

/** A cover or artist picture file, as a scan sees it. */
export interface PictureFile {
  libraryId: string;
  rel: string;
  /** Differs when the file may have another content. */
  signature: string;
}

/** The picture files of each album and artist which has any. */
export interface PictureSources {
  albums: Map<string, string>;
  artists: Map<string, string>;
}

/** The ids whose value was added, changed or removed. */
export function changedKeys(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((id) =>
    before.get(id) !== after.get(id)
  );
}

/** What the files in an item's folders amount to, in the order of the folders. */
export function pictureKeys(
  folders: ReadonlyMap<string, readonly string[]>,
  files: ReadonlyMap<string, readonly string[]>,
): Map<string, string> {
  const keys = new Map<string, string>();
  for (const [id, directories] of folders) {
    const found = directories.flatMap((directory) =>
      files.get(directory) ?? []
    );
    if (found.length) keys.set(id, JSON.stringify(found));
  }
  return keys;
}

/** Each folder with its picture files, for covers or for artists. */
export async function pictureFolders(
  q: Queries,
  matches: (name: string) => boolean,
): Promise<Map<string, string[]>> {
  const rows = await q.all<{ root: string; rel: string; signature: string }>(
    `SELECT l.path AS root, p.rel_path AS rel, p.signature
    FROM catalog_pictures p JOIN libraries l ON l.id = p.library_id
    ORDER BY p.library_id, p.rel_path`,
  );
  const folders = new Map<string, string[]>();
  for (const { root, rel, signature } of rows) {
    if (!matches(rel.slice(rel.lastIndexOf('/') + 1))) continue;
    const directory = dirname(`${root.replace(/\/+$/, '')}/${rel}`);
    const files = folders.get(directory) ?? [];
    files.push(`${rel}\n${signature}`);
    folders.set(directory, files);
  }
  return folders;
}

/** Remember the picture files which a scan saw. Those it did not cover stay. */
export async function writePictures(
  q: Queries,
  pictures: readonly PictureFile[],
  coverage: ScanCoverage,
): Promise<void> {
  const known = await q.all<
    { library_id: string; rel_path: string; signature: string }
  >('SELECT library_id, rel_path, signature FROM catalog_pictures');
  const rows = [
    ...known.filter((row) => !covered(coverage, row.library_id, row.rel_path)),
    ...pictures.filter(({ libraryId, rel }) =>
      covered(coverage, libraryId, rel)
    ).map(({ libraryId, rel, signature }) => ({
      library_id: libraryId,
      rel_path: rel,
      signature,
    })),
  ];
  const text = (row: typeof known[number]) =>
    JSON.stringify([row.library_id, row.rel_path, row.signature]);
  if (
    !new Set(known.map(text)).symmetricDifference(new Set(rows.map(text)))
      .size
  ) return;
  await q.run('DELETE FROM catalog_pictures');
  await (await rowSets(q, ['catalog_pictures'])).append(
    'catalog_pictures',
    rows,
  );
}

const SNAPSHOTS = {
  files: 'album_id, artist_id',
  albums: 'name, album_artist_id',
  artists: 'musicbrainz_id',
};

/** Compares every song, album and artist before and after `change`. */
export async function trackCatalogChanges(
  q: Queries,
  pictures: () => Promise<PictureSources>,
  change: () => Promise<void>,
): Promise<CatalogChanges> {
  const tables = Object.entries(SNAPSHOTS);
  const before = await pictures();
  for (const [table, columns] of tables) {
    await q.run(
      `CREATE OR REPLACE TEMP TABLE earlier_${table} AS
      SELECT id, ${columns}, hash(${table}) AS facts FROM ${table}`,
    );
  }
  await change();
  for (const [table, columns] of tables) {
    const both = columns.split(', ').map((column) =>
      `earlier.${column} AS earlier_${column}, current.${column}`
    );
    await q.run(
      `CREATE OR REPLACE TEMP TABLE changed_${table} AS
      SELECT coalesce(current.id, earlier.id) AS id, ${both.join(', ')},
        ${table === 'files' ? 'current.tag_details' : 'NULL'} AS tag_details
      FROM earlier_${table} earlier
      FULL JOIN ${table} current ON current.id = earlier.id
      WHERE earlier.id IS NULL OR current.id IS NULL
        OR earlier.facts <> hash(current)`,
    );
  }
  const after = await pictures();
  const ids = async (sql: string) =>
    (await q.all<{ id: string }>(
      `SELECT DISTINCT id FROM (${sql}) WHERE id IS NOT NULL`,
    )).map((row) => row.id);
  const songs = await ids(`SELECT id FROM changed_files
    UNION ALL SELECT f.id FROM files f JOIN changed_albums al
      ON al.id = f.album_id AND al.name IS DISTINCT FROM al.earlier_name
    UNION ALL SELECT f.id FROM files f JOIN changed_artists ar
      ON ar.id = f.artist_id
      AND ar.musicbrainz_id IS DISTINCT FROM ar.earlier_musicbrainz_id`);
  const albums = await ids(`SELECT id FROM changed_albums
    UNION ALL SELECT unnest([album_id, earlier_album_id]) FROM changed_files`);
  const artists = await ids(`SELECT id FROM changed_artists
    UNION ALL
    SELECT unnest([album_artist_id, earlier_album_artist_id])
    FROM changed_albums
    UNION ALL SELECT unnest([artist_id, earlier_artist_id]) FROM changed_files
    UNION ALL SELECT al.album_artist_id FROM albums al
      JOIN changed_files f ON al.id IN (f.album_id, f.earlier_album_id)
    UNION ALL SELECT json_extract_string(credit, '$.artist.id')
      FROM changed_files, UNNEST(json_extract(tag_details, '$.credits[*]'))
        AS c(credit)`);
  for (const [table] of tables) {
    await q.run(`DROP TABLE earlier_${table}`);
    await q.run(`DROP TABLE changed_${table}`);
  }
  const union = (found: string[], other: string[]) => [
    ...new Set([...found, ...other]),
  ];
  return {
    songs,
    albums: union(albums, changedKeys(before.albums, after.albums)),
    artists: union(artists, changedKeys(before.artists, after.artists)),
  };
}
