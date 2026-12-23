import { esc, type Queries } from './engine.ts';

function bumpPlaylistVersions(q: Queries, where: string) {
  return q.run(
    `UPDATE playlists SET changed_at = now(), version = version + 1 WHERE ${where}`,
  );
}

export function bumpPlaylistVersion(q: Queries, playlistId: string) {
  return bumpPlaylistVersions(q, `id = ${esc(playlistId)}`);
}

async function visiblePlaylistTracks(q: Queries): Promise<Set<string>> {
  const rows = await q.all<{ id: string }>(
    'SELECT DISTINCT f.id FROM files f JOIN playlist_tracks pt ON pt.track_id = f.id',
  );
  return new Set(rows.map(({ id }) => id));
}

/** Run inside the catalog write's transaction. Visible positions change only
 * when a referenced song appears or disappears, not when a scan rewrites it. */
export async function trackPlaylistVisibility(
  q: Queries,
  change: () => Promise<void>,
): Promise<void> {
  const before = await visiblePlaylistTracks(q);
  await change();
  const after = await visiblePlaylistTracks(q);
  const changed = [...before.symmetricDifference(after)];
  if (!changed.length) return;
  await bumpPlaylistVersions(
    q,
    `id IN (SELECT playlist_id FROM playlist_tracks
    WHERE track_id IN (${changed.map(esc).join(', ')}))`,
  );
}
