import { esc, type Queries } from './engine.ts';

/** A retained identity is usable only in a still-configured library. Current
 * catalog rows keep their existing eligibility, including legacy rows. */
export function knownSongPredicate(id: string): string {
  return `(EXISTS (SELECT 1 FROM files WHERE id = ${id}) OR EXISTS (
    SELECT 1 FROM file_identity fi JOIN libraries l ON l.id = fi.library_id
    WHERE fi.id = ${id}))`;
}

export async function knownSong(q: Queries, id: string): Promise<boolean> {
  const [row] = await q.all<{ known: boolean }>(
    `SELECT ${knownSongPredicate(esc(id))} AS known`,
  );
  return row.known;
}
