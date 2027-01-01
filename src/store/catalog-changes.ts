// What a write of the catalog changed. The helpers share the caller's slot and
// transaction, so whatever depends on a change can be recorded together with it.
import { dirname } from 'node:path';
import { covered, type ScanCoverage } from '../scan-scope.ts';
import type { Queries, Reads } from './engine.ts';
import { rowSets } from './row-sets.ts';

/** New, changed and removed items, each once and in no particular order. */
export interface CatalogChanges {
  /** Songs which show something else, also when only their album has another
   * name or their artist another MusicBrainz ID. */
  songs: string[];
  /** Changed albums, the albums of these songs before and now, and albums with
   * other cover files. */
  albums: string[];
  /** Changed artists, everyone credited in these songs and the artists of these
   * albums before and now, and artists with other picture files. */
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
  q: Reads,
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

/** Adds picture files which are not known yet. Returns whether any was. */
export async function addPictures(
  q: Queries,
  files: readonly { path: string; signature: string }[],
): Promise<boolean> {
  const libraries = await q.all<{ id: string; path: string }>(
    'SELECT id, path FROM libraries',
  );
  const known = new Set(
    (await q.all<{ library_id: string; rel_path: string }>(
      'SELECT library_id, rel_path FROM catalog_pictures',
    )).map((row) => JSON.stringify([row.library_id, row.rel_path])),
  );
  const rows = [];
  for (const { path, signature } of files) {
    for (const { id, path: root } of libraries) {
      const prefix = `${root.replace(/\/+$/, '')}/`;
      if (!path.startsWith(prefix)) continue;
      const rel = path.slice(prefix.length);
      const key = JSON.stringify([id, rel]);
      if (known.has(key)) continue;
      known.add(key);
      rows.push({ library_id: id, rel_path: rel, signature });
    }
  }
  await (await rowSets(q, ['catalog_pictures'])).append(
    'catalog_pictures',
    rows,
  );
  return rows.length > 0;
}

/** By table, what else has to be known of a row's earlier version. */
const LINKS = {
  files: 'album_id, artist_id, tag_details',
  albums: 'name, folder_name, album_artist_id',
  artists: 'musicbrainz_id',
};

/** Compares every song, album and artist before and after `change`. */
export async function trackCatalogChanges(
  q: Queries,
  pictures: () => Promise<PictureSources>,
  change: () => Promise<void>,
): Promise<CatalogChanges> {
  const tables = Object.entries(LINKS);
  const before = await pictures();
  for (const [table, columns] of tables) {
    await q.run(
      `CREATE OR REPLACE TEMP TABLE earlier_${table} AS
      SELECT id, ${columns}, hash(${table}) AS facts FROM ${table}`,
    );
  }
  await change();
  for (const [table] of tables) {
    await q.run(
      `CREATE OR REPLACE TEMP TABLE changed_${table} AS
      SELECT coalesce(current.id, earlier.id) AS id
      FROM earlier_${table} earlier
      FULL JOIN ${table} current ON current.id = earlier.id
      WHERE earlier.id IS NULL OR current.id IS NULL
        OR earlier.facts <> hash(current)`,
    );
  }
  // An unchanged song shows something else when its album has another name, or
  // its artist another ID. Then every link counts, the former ones too.
  await q.run(`CREATE OR REPLACE TEMP TABLE touched_songs AS
    WITH touched AS (
      SELECT id FROM changed_files
      UNION SELECT f.id FROM files f
        JOIN albums al ON al.id = f.album_id
        JOIN earlier_albums earlier ON earlier.id = al.id
        WHERE (al.name, al.folder_name)
          IS DISTINCT FROM (earlier.name, earlier.folder_name)
      UNION SELECT f.id FROM files f
        JOIN artists ar ON ar.id = f.artist_id
        JOIN earlier_artists earlier ON earlier.id = ar.id
        WHERE ar.musicbrainz_id IS DISTINCT FROM earlier.musicbrainz_id
    )
    SELECT id, album_id, artist_id, tag_details FROM files
      WHERE id IN (SELECT id FROM touched)
    UNION ALL SELECT id, album_id, artist_id, tag_details FROM earlier_files
      WHERE id IN (SELECT id FROM touched)`);
  await q.run(`CREATE OR REPLACE TEMP TABLE touched_albums AS
    SELECT id FROM changed_albums
    UNION SELECT album_id FROM touched_songs WHERE album_id IS NOT NULL`);
  const after = await pictures();
  const ids = async (sql: string) =>
    (await q.all<{ id: string }>(
      `SELECT DISTINCT id FROM (${sql}) WHERE id IS NOT NULL`,
    )).map((row) => row.id);
  const songs = await ids('SELECT id FROM touched_songs');
  const albums = await ids('SELECT id FROM touched_albums');
  const artists = await ids(`SELECT id FROM changed_artists
    UNION ALL SELECT artist_id FROM touched_songs
    UNION ALL SELECT json_extract_string(credit, '$.artist.id')
      FROM touched_songs, UNNEST(json_extract(tag_details, '$.credits[*]'))
        AS c(credit)
    UNION ALL SELECT album_artist_id FROM albums
      WHERE id IN (SELECT id FROM touched_albums)
    UNION ALL SELECT album_artist_id FROM earlier_albums
      WHERE id IN (SELECT id FROM touched_albums)`);
  for (const [table] of tables) {
    await q.run(`DROP TABLE earlier_${table}`);
    await q.run(`DROP TABLE changed_${table}`);
  }
  await q.run('DROP TABLE touched_songs');
  await q.run('DROP TABLE touched_albums');
  const union = (found: string[], other: string[]) => [
    ...new Set([...found, ...other]),
  ];
  return {
    songs,
    albums: union(albums, changedKeys(before.albums, after.albums)),
    artists: union(artists, changedKeys(before.artists, after.artists)),
  };
}
