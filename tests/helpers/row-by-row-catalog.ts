/** What a scan wrote before it wrote sets: one statement per row. It is kept as
 * the reference, since the sets must leave exactly the same rows. */
import {
  albumMetadataColumns,
  songMetadataColumns,
} from '../../src/store/catalog-metadata.ts';
import type { AlbumMetadata, SongMetadata } from '../../src/metadata.ts';
import type { CatalogSnapshot } from '../../src/store/catalog.ts';
import type { EntityType, LocalVersion } from '../../src/store/candidates.ts';
import { advanceCatalogRevision } from '../../src/store/catalog-revision.ts';
import { atomic, engineForTesting, esc } from '../../src/store/engine.ts';
import type { Queries } from '../../src/store/engine.ts';
import type { Store } from '../../src/store/index.ts';
import { trackPlaylistVisibility } from '../../src/store/playlist-versions.ts';
import { covered } from '../../src/scan-scope.ts';
import { writeScanResult } from '../../src/store/scan.ts';

const jsonFields = ['discTitles', 'tagDetails', 'artistDetails'];
const nullable = (value: string | null | undefined) =>
  value == null ? 'NULL' : esc(value);

async function writeMetadata(
  q: Queries,
  table: 'files' | 'albums',
  id: string,
  metadata: SongMetadata | AlbumMetadata | undefined,
): Promise<void> {
  if (!metadata) return;
  const columns = table === 'files'
    ? songMetadataColumns
    : albumMetadataColumns;
  const assignments = Object.entries(columns).map(([key, column]) => {
    const value = (metadata as unknown as Record<string, unknown>)[key];
    const literal = value == null
      ? 'NULL'
      : typeof value === 'string'
      ? esc(value)
      : typeof value === 'number'
      ? String(value)
      : typeof value === 'boolean'
      ? String(value)
      : jsonFields.includes(key)
      ? `${esc(JSON.stringify(value))}::JSON`
      : `[${(value as string[]).map(esc).join(', ')}]::VARCHAR[]`;
    return `${column} = ${literal}`;
  });
  await q.run(
    `UPDATE ${table} SET ${assignments.join(', ')} WHERE id = ${esc(id)}`,
  );
}

async function replaceCatalog(
  q: Queries,
  snapshot: CatalogSnapshot,
): Promise<void> {
  const { artists, albums, files, events } = snapshot;
  const byId = new Set(snapshot.retainedIds);
  const affected = snapshot.coverage
    ? (await q.all<{ id: string; library_id: string; rel_path: string }>(
      `SELECT id, library_id, rel_path FROM file_identity
       UNION ALL
       SELECT f.id, f.library_id, substring(f.path, length(rtrim(l.path, '/')) + 2) AS rel_path
       FROM files f JOIN libraries l ON l.id = f.library_id
       WHERE NOT EXISTS (SELECT 1 FROM file_identity fi WHERE fi.id = f.id)`,
    ))
      .filter((r) => covered(snapshot.coverage!, r.library_id, r.rel_path)).map(
        (r) => r.id,
      )
    : null;
  const ids = (values: string[]) =>
    values.length ? values.map(esc).join(', ') : "''";
  await q.run(
    `UPDATE file_identity SET present = false${
      affected ? ` WHERE id IN (${ids(affected)})` : ''
    }`,
  );
  for (const file of files) {
    const values = `${esc(file.libraryId)}, ${esc(file.rel)}, true, now(), ${
      file.stat.size ?? 'NULL'
    }, ${file.stat.mtime_ms ?? 'NULL'}, ${file.stat.dev ?? 'NULL'}, ${
      file.stat.ino ?? 'NULL'
    }, ${nullable(file.fingerprint)}, ${file.fingerprintScanned}, ${
      nullable(file.pcmMd5)
    }, ${nullable(file.albumId)}`;
    if (byId.has(file.id)) {
      await q.run(`UPDATE file_identity SET
          library_id = ${esc(file.libraryId)}, rel_path = ${esc(file.rel)},
          present = true, last_seen_at = now(), size = ${
        file.stat.size ?? 'NULL'
      },
          mtime_ms = ${file.stat.mtime_ms ?? 'NULL'}, dev = ${
        file.stat.dev ?? 'NULL'
      },
          ino = ${file.stat.ino ?? 'NULL'}, fingerprint = ${
        nullable(file.fingerprint)
      },
          fingerprint_scanned = ${file.fingerprintScanned},
          pcm_md5 = ${nullable(file.pcmMd5)}, album_id = ${
        nullable(file.albumId)
      } WHERE id = ${esc(file.id)}`);
    } else {
      await q.run(`INSERT INTO file_identity
          (id, first_seen_at, library_id, rel_path, present, last_seen_at, size, mtime_ms, dev, ino, fingerprint, fingerprint_scanned, pcm_md5, album_id)
          VALUES (${esc(file.id)}, now(), ${values})`);
    }
  }
  for (const event of events) {
    await q.run(`INSERT INTO file_events
        (occurred_at, kind, file_id, fingerprint, from_library_id, from_path, to_library_id, to_path, candidates)
        VALUES (now(), ${esc(event.kind)}, ${esc(event.file.id)}, ${
      nullable(event.file.fingerprint)
    },
          ${nullable(event.from?.library_id)}, ${
      nullable(event.from?.rel_path)
    },
          ${esc(event.file.libraryId)}, ${esc(event.file.rel)},
          [${(event.candidates ?? []).map(esc).join(', ')}]::VARCHAR[])`);
  }

  // Rebuild catalog tables as before, using the resolved song ids.
  // Grouping includes retained songs, so only absent albums lose presence.
  await q.run(
    `UPDATE album_identity SET present = false WHERE id NOT IN (${
      ids(snapshot.albumIdentities.map((a) => a.id))
    })`,
  );
  for (const identity of snapshot.albumIdentities) {
    await q.run(`INSERT INTO album_identity (id, library_id, root_dir, present)
      VALUES (${esc(identity.id)}, ${esc(identity.libraryId)}, ${
      esc(identity.rootDir)
    }, true)
      ON CONFLICT (id) DO UPDATE SET library_id = excluded.library_id,
        root_dir = excluded.root_dir, present = true`);
  }
  for (const event of snapshot.albumEvents) {
    await q.run(`INSERT INTO album_events
      ("at", kind, album_id, from_library_id, from_root, to_library_id, to_root, candidates)
      VALUES (now(), ${esc(event.kind)}, ${esc(event.albumId)},
        ${nullable(event.from?.libraryId)}, ${nullable(event.from?.rootDir)},
        ${nullable(event.to?.libraryId)}, ${nullable(event.to?.rootDir)},
        [${(event.candidates ?? []).map(esc).join(', ')}]::VARCHAR[])`);
  }
  await q.run(
    `DELETE FROM files${affected ? ` WHERE id IN (${ids(affected)})` : ''}`,
  );
  await q.run(
    `DELETE FROM albums WHERE id NOT IN (${ids(albums.map((a) => a.id))})`,
  );

  const artistStmt = await q.prepare(
    'INSERT INTO artists (id, name, musicbrainz_id, sort_name) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, musicbrainz_id = excluded.musicbrainz_id, sort_name = excluded.sort_name',
  );
  try {
    for (const artist of artists) {
      artistStmt.bindVarchar(1, artist.id);
      artistStmt.bindVarchar(2, artist.name);
      if (artist.musicBrainzId == null) artistStmt.bindNull(3);
      else artistStmt.bindVarchar(3, artist.musicBrainzId);
      if (artist.sortName == null) artistStmt.bindNull(4);
      else artistStmt.bindVarchar(4, artist.sortName);
      await artistStmt.run();
    }
  } finally {
    artistStmt.destroySync();
  }

  const albumStmt = await q.prepare(
    'INSERT INTO albums (id, name, album_artist_id, artist_kind, library_id, root_dir, folder_name) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, album_artist_id = excluded.album_artist_id, artist_kind = excluded.artist_kind, library_id = excluded.library_id, root_dir = excluded.root_dir, folder_name = excluded.folder_name',
  );
  try {
    for (const album of albums) {
      albumStmt.bindVarchar(1, album.id);
      if (album.name === null) albumStmt.bindNull(2);
      else albumStmt.bindVarchar(2, album.name);
      if (album.albumArtistId === null) albumStmt.bindNull(3);
      else albumStmt.bindVarchar(3, album.albumArtistId);
      albumStmt.bindVarchar(4, album.artistKind);
      albumStmt.bindVarchar(5, album.libraryId);
      albumStmt.bindVarchar(6, album.rootDir);
      albumStmt.bindVarchar(7, album.folderName);
      await albumStmt.run();
      await writeMetadata(q, 'albums', album.id, album.metadata);
    }
  } finally {
    albumStmt.destroySync();
  }

  const fileStmt = await q.prepare(
    `INSERT INTO files (id, path, library_id, mtime, size, title, album_id,
        artist_id, track, disc, duration_ms, genre, year, is_video, has_lyrics, picture_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  try {
    for (const file of files) {
      fileStmt.bindVarchar(1, file.id);
      fileStmt.bindVarchar(2, file.path);
      fileStmt.bindVarchar(3, file.libraryId);
      if (file.stat.mtime_ms === null) fileStmt.bindNull(4);
      else fileStmt.bindBigInt(4, BigInt(file.stat.mtime_ms));
      if (file.stat.size === null) fileStmt.bindNull(5);
      else fileStmt.bindBigInt(5, BigInt(file.stat.size));
      if (file.title === null) fileStmt.bindNull(6);
      else fileStmt.bindVarchar(6, file.title);
      if (file.albumId === null) fileStmt.bindNull(7);
      else fileStmt.bindVarchar(7, file.albumId);
      if (file.artistId === null) fileStmt.bindNull(8);
      else fileStmt.bindVarchar(8, file.artistId);
      if (file.track === null) fileStmt.bindNull(9);
      else fileStmt.bindInteger(9, file.track);
      if (file.disc === null) fileStmt.bindNull(10);
      else fileStmt.bindInteger(10, file.disc);
      if (file.durationMs === null) fileStmt.bindNull(11);
      else fileStmt.bindInteger(11, file.durationMs);
      if (file.genre === null) fileStmt.bindNull(12);
      else fileStmt.bindVarchar(12, file.genre);
      if (file.year === null) fileStmt.bindNull(13);
      else fileStmt.bindInteger(13, file.year);
      fileStmt.bindBoolean(14, file.isVideo);
      fileStmt.bindBoolean(15, file.hasLyrics ?? false);
      if (file.pictureHash == null) fileStmt.bindNull(16);
      else fileStmt.bindVarchar(16, file.pictureHash);
      await fileStmt.run();
      await writeMetadata(q, 'files', file.id, file.metadata);
      if (file.albumInput) {
        await q.run(
          `UPDATE files SET album_input = ${
            esc(JSON.stringify(file.albumInput))
          }::JSON WHERE id = ${esc(file.id)}`,
        );
      }
      if (file.scanFacts) {
        await q.run(
          `UPDATE files SET scan_facts = ${
            esc(JSON.stringify(file.scanFacts))
          }::JSON WHERE id = ${esc(file.id)}`,
        );
      }
      if (file.video) {
        await q.run(
          `UPDATE files SET video_details = ${
            esc(JSON.stringify(file.video))
          }::JSON WHERE id = ${esc(file.id)}`,
        );
      }
    }
  } finally {
    fileStmt.destroySync();
  }
  for (const file of snapshot.preserved ?? []) {
    await q.run(
      `UPDATE files SET album_id = ${nullable(file.albumId)} WHERE id = ${
        esc(file.id)
      } AND album_id IS DISTINCT FROM ${nullable(file.albumId)}`,
    );
    await q.run(
      `UPDATE file_identity SET album_id = ${
        nullable(file.albumId)
      } WHERE id = ${esc(file.id)} AND album_id IS DISTINCT FROM ${
        nullable(file.albumId)
      }`,
    );
  }
  await pruneArtists(q);
}

async function pruneArtists(q: Queries): Promise<void> {
  await q.run(`DELETE FROM artists ar WHERE NOT EXISTS (
    SELECT 1 FROM catalog_artist_roles cr WHERE cr.id = ar.id)`);
}

async function replaceLocal(
  q: Queries,
  kind: 'cover' | 'lyrics',
  entityType: EntityType,
  entityId: string,
  versions: LocalVersion[],
): Promise<string[]> {
  const changed = new Set<string>();
  const change = async (sql: string) => {
    for (const { id } of await q.all<{ id: string }>(`${sql} RETURNING id`)) {
      changed.add(id);
    }
  };
  const scope = `entity_type = ${esc(entityType)} AND kind = ${
    esc(kind)
  } AND entity_id = ${esc(entityId)} AND source = 'local'`;
  const open = `${scope} AND state = 'open'`;
  const unrequested = kind === 'lyrics'
    ? `AND NOT EXISTS (SELECT 1 FROM lookup_jobs j WHERE j.plugin = 'core.unify'
      AND j.facts_hash = candidates.id AND j.state IN ('waiting', 'active'))`
    : '';
  const hashes = versions.map((v) => esc(v.imageHash));
  await change(`DELETE FROM candidates WHERE ${open} ${unrequested}
    AND json_extract_string(details, '$.preserved') IS DISTINCT FROM 'true'
    ${hashes.length ? `AND image_hash NOT IN (${hashes.join(',')})` : ''}`);
  for (const version of versions) {
    const same = `image_hash = ${esc(version.imageHash)}`;
    await change(`UPDATE candidates SET origin = ${esc(version.origin)},
      library_id = ${nullable(version.libraryId)},
      image_ext = ${esc(version.imageExt)} WHERE ${open} AND ${same}
      AND NOT (origin = ${esc(version.origin)}
        AND library_id IS NOT DISTINCT FROM ${nullable(version.libraryId)}
        AND image_ext = ${esc(version.imageExt)})`);
    if (kind === 'lyrics' && version.details) {
      const details = esc(JSON.stringify(version.details));
      await change(`UPDATE candidates SET details = ${details}
        WHERE ${open} AND ${same} ${unrequested} AND details <> ${details}
        AND json_extract_string(details, '$.preserved') IS DISTINCT FROM 'true'`);
    }
  }
  for (const version of versions) {
    const same = `image_hash = ${esc(version.imageHash)}`;
    if (
      (await q.all(`SELECT 1 FROM candidates WHERE ${scope} AND ${same}`))
        .length
    ) continue;
    await change(`INSERT INTO candidates (id, entity_type, entity_id, kind,
        source, state, image_hash, image_ext, library_id, origin, found_at,
        details)
      VALUES (${esc(crypto.randomUUID())}, ${esc(entityType)},
        ${esc(entityId)}, ${esc(kind)}, 'local', 'open',
        ${esc(version.imageHash)}, ${esc(version.imageExt)},
        ${nullable(version.libraryId)}, ${esc(version.origin)},
        to_timestamp(${Date.now()} / 1000.0),
        ${esc(JSON.stringify(version.details ?? {}))})`);
  }
  return [...changed];
}

/** The same store, but scans write it row by row. */
export function rowByRow(store: Store): Store {
  const engine = engineForTesting(store);
  return {
    ...store,
    catalog: {
      ...store.catalog,
      replaceCatalog: (snapshot) =>
        atomic(engine, async (q) => {
          await trackPlaylistVisibility(q, () => replaceCatalog(q, snapshot));
          const changed = snapshot.scanResult
            ? await writeScanResult(q, snapshot.scanResult)
            : [];
          await advanceCatalogRevision(q);
          return {
            libraries: changed,
            changes: { songs: [], albums: [], artists: [] },
          };
        }),
    },
    candidates: {
      ...store.candidates,
      async reconcileLocal(kind, entityType, entities, _signal, changed) {
        for (const { id, versions } of entities) {
          const ids = await atomic(
            engine,
            (q) => replaceLocal(q, kind, entityType, id, versions),
          );
          changed?.(ids);
        }
      },
    },
  };
}
