// What saving into song files gave: the writer's answer for one file as it was
// then, and how far an accepted album cover got.
import { atomic, type Engine, esc, type Queries } from './engine.ts';
import { rowSets } from './row-sets.ts';
import { type TagRefusal, tagRefusalReason } from '../tag-refusal.ts';

/** The file an answer is about. Another date or size makes it another file. */
export interface SavedFile {
  size: number;
  mtimeMs: number;
}
export interface SaveAnswer extends SavedFile {
  /** The writer which gave it. A newer one is asked again. */
  writer: number;
  /** null: this change can be saved. */
  reason: TagRefusal | null;
}
export interface CoverResult {
  /** Songs which have the cover now, also if they had it before. */
  changed: string[];
  refused: { songId: string; reason: TagRefusal }[];
  /** Songs which could not be read or saved this time. */
  waiting: string[];
}
/** The same facts as the API tells them. */
export interface ProposalFiles {
  songCount: number;
  changedCount: number;
  refused: { songId: string; title: string; code: string; message: string }[];
  waitingCount: number;
}

export async function coverFiles(
  q: Queries,
  candidateIds: readonly string[],
): Promise<Map<string, ProposalFiles>> {
  if (!candidateIds.length) return new Map();
  const results = (await q.all<{ id: string; result: string }>(
    // An older release saves again without a result of its own.
    `SELECT c.id, r.result::VARCHAR AS result
    FROM cover_results r JOIN candidates c ON c.id = r.candidate_id
    WHERE c.id IN (${candidateIds.map(esc).join(', ')})
      AND coalesce(r.result->>'jobId', c.publication_job_id)
        IS NOT DISTINCT FROM c.publication_job_id`,
  )).map(({ id, result }) => ({
    id,
    result: JSON.parse(result) as CoverResult,
  }));
  const songIds = results.flatMap(({ result }) =>
    result.refused.map(({ songId }) => songId)
  );
  const titles = new Map(
    songIds.length
      ? (await q.all<{ id: string; title: string }>(
        `SELECT id, coalesce(title, parse_filename(path)) AS title FROM files
        WHERE id IN (${[...new Set(songIds)].map(esc).join(', ')})`,
      )).map(({ id, title }) => [id, title])
      : [],
  );
  return new Map(results.map(({ id, result }) => [id, {
    songCount: result.changed.length + result.refused.length +
      result.waiting.length,
    changedCount: result.changed.length,
    refused: result.refused.map(({ songId, reason }) => ({
      songId,
      title: titles.get(songId) ?? '',
      code: reason,
      message: tagRefusalReason(reason),
    })),
    waitingCount: result.waiting.length,
  }]));
}

/** Not an answer about a change, only the note that a scan was here. */
const FIRST_LOOK = 'first-look';

export function createSavesStore(engine: Engine) {
  return {
    answer(songId: string, change: string): Promise<SaveAnswer | null> {
      return engine.exclusive(async (q) =>
        (await q.all<SaveAnswer>(
          `SELECT size::DOUBLE AS size, mtime_ms::DOUBLE AS "mtimeMs", writer,
            reason
          FROM save_answers WHERE song_id = ? AND change = ?`,
          [songId, change],
        ))[0] ?? null
      );
    },
    remember(
      songId: string,
      change: string,
      answer: SaveAnswer,
    ): Promise<void> {
      return atomic(engine, async (q) => {
        // A song has one current tag fix, so an answer about another is over.
        const same = change.startsWith('fields:')
          ? `starts_with(change, 'fields:')`
          : `change = ${esc(change)}`;
        await q.run(`DELETE FROM save_answers
          WHERE song_id = ${esc(songId)} AND ${same}`);
        await (await rowSets(q, ['save_answers'])).append('save_answers', [{
          song_id: songId,
          change,
          size: answer.size,
          mtime_ms: answer.mtimeMs,
          writer: answer.writer,
          reason: answer.reason,
        }]);
      });
    },
    /** Songs with a tag fix that only an older writer was asked about. */
    songsToAskAgain(writer: number): Promise<Set<string>> {
      return engine.exclusive(async (q) =>
        new Set(
          (await q.all<{ id: string }>(
            `SELECT song_id AS id FROM save_answers
            WHERE starts_with(change, 'fields:') AND reason IS NOT NULL
              AND writer <> ${writer}`,
          )).map((row) => row.id),
        )
      );
    },
    /** WAV files from before this writer could save them: no scan has offered
     * them any fix, and an unchanged file gives none a reason to look. */
    wavsToLookAt(): Promise<Set<string>> {
      return engine.exclusive(async (q) =>
        new Set(
          (await q.all<{ id: string }>(
            `SELECT id FROM files WHERE lower(path) LIKE '%.wav'
              AND id NOT IN (SELECT song_id FROM save_answers
                WHERE change = '${FIRST_LOOK}')`,
          )).map((row) => row.id),
        )
      );
    },
    lookedAt(songIds: readonly string[]): Promise<void> {
      return atomic(engine, async (q) => {
        await (await rowSets(q, ['save_answers'])).append(
          'save_answers',
          songIds.map((song_id) => ({
            song_id,
            change: FIRST_LOOK,
            size: 0,
            mtime_ms: 0,
            writer: 0,
            reason: null,
          })),
        );
      });
    },
    forget(songId: string, change: string): Promise<void> {
      return engine.exclusive((q) =>
        q.run(`DELETE FROM save_answers
          WHERE song_id = ${esc(songId)} AND change = ${esc(change)}`)
      );
    },
    /** Answers about songs that left the catalog. */
    forgetMissing(): Promise<void> {
      return engine.exclusive((q) =>
        q.run(`DELETE FROM save_answers
          WHERE song_id NOT IN (SELECT id FROM files)`)
      );
    },
    /** Songs whose own picture stays, although their album's cover is decided. */
    songsWithoutCover(writer: number): Promise<Set<string>> {
      return engine.exclusive(async (q) =>
        new Set(
          (await q.all<{ id: string }>(
            `SELECT i.id FROM save_answers a JOIN file_identity i
              ON i.id = a.song_id AND i.size = a.size AND i.mtime_ms = a.mtime_ms
            WHERE a.change = 'cover' AND a.reason IS NOT NULL
              AND a.writer = ${writer}
              AND EXISTS (SELECT 1 FROM candidates c
                WHERE c.entity_type = 'album' AND c.kind = 'cover'
                  AND c.state = 'accepted' AND c.entity_id = i.album_id)`,
          )).map((row) => row.id),
        )
      );
    },
    /** Together with the save it is about: a later one makes it outdated. */
    recordCover(candidateId: string, result: CoverResult): Promise<void> {
      return atomic(engine, async (q) => {
        await q.run(`DELETE FROM cover_results
          WHERE candidate_id = ${esc(candidateId)}`);
        const [candidate] = await q.all<{ jobId: string | null }>(
          `SELECT publication_job_id AS "jobId" FROM candidates
          WHERE id = ${esc(candidateId)}`,
        );
        const saved = JSON.stringify({ ...result, jobId: candidate?.jobId });
        await q.run(`INSERT INTO cover_results (candidate_id, result)
          VALUES (${esc(candidateId)}, ${esc(saved)})`);
      });
    },
  };
}
