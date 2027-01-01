import {
  atomic,
  bothWays,
  type Engine,
  esc,
  type Queries,
  type Reads,
} from './engine.ts';
import { idSet, rowSets } from './row-sets.ts';
import { coverFiles, type ProposalFiles } from './saves.ts';
import {
  completeFailedLookup,
  type createLookupsStore,
  FILES_MOVING,
} from './lookups.ts';
import { type PageWindow, pageWindowSql } from './paging.ts';
import { isDeepStrictEqual } from 'node:util';
import { relocationText } from '../relocation-text.ts';
import {
  addRelocationIn,
  type NewRelocation,
  type Relocation,
  type RelocationProblem,
  type Side,
} from './relocations.ts';
import {
  markedTagRefusal,
  type TagRefusal,
  tagRefusalReason,
  tagRefusalText,
} from '../tag-refusal.ts';

export type EntityType = 'album' | 'song' | 'artist';
export type CandidateState = 'open' | 'accepted' | 'rejected' | 'edited';
export interface CandidateInput {
  entityType: EntityType;
  entityId: string;
  /** `path`: other names for the files of an album. */
  kind: 'cover' | 'fields' | 'lyrics' | 'path';
  source: string;
  confidence: 'strong' | 'medium' | 'low' | null;
  imageHash: string;
  imageExt: string;
  /** null for artist images kept in the server's data directory. */
  libraryId: string | null;
  /** Source URL, library-relative image path, or kept song id. */
  origin: string;
  details?: Record<string, unknown>;
  foundAtMs?: number;
}
export interface Candidate
  extends Omit<CandidateInput, 'details' | 'foundAtMs'> {
  id: string;
  state: CandidateState;
  details: Record<string, unknown>;
  foundAtMs: number;
  decidedAtMs: number | null;
}
export interface PublicationStatus {
  state: 'none' | 'pending' | 'failed';
  error: { code: string; message: string } | null;
  attempts: number;
  updatedAtMs: number | null;
}
export type CandidateWithPublication = Candidate & {
  publication: PublicationStatus;
  /** How far saving into the album's songs got; null before any of it. */
  files: ProposalFiles | null;
  /** Why the song's file can't take an open proposal, if that is known. */
  refusal: { code: string; message: string } | null;
};
type CandidateFilters =
  & Partial<Pick<Candidate, 'state' | 'kind' | 'entityType' | 'entityId'>>
  & {
    /** Only tag fixes that can't be saved. They are left out otherwise. */
    refused?: boolean;
    /** Decided at this time or later, in epoch milliseconds. */
    decidedFromMs?: number;
    /** Decided before this time. */
    decidedToMs?: number;
  };

export class CandidateNotFoundError extends Error {
  override name = 'CandidateNotFoundError';
  readonly code = 'not_found';

  constructor() {
    super('Candidate not found');
  }
}

export class PublicationPendingError extends Error {
  override name = 'PublicationPendingError';
  readonly code = 'publication_pending';

  constructor() {
    super('Proposal publication is already pending');
  }
}

export class ProposalChangedError extends Error {
  override name = 'ProposalChangedError';
  readonly code = 'proposal_changed';
  constructor() {
    super('The chosen tag values or proposal changed');
  }
}

/** The file is not where the catalog says. It may have moved, and jobs follow
 * the song: after the next scan another attempt can succeed. */
export class SongFileMissingError extends ProposalChangedError {
  override message = 'The song file cannot be found';
}

/** Something else is at the song's path now. Writing there could change a file
 * that isn't in the library, so another attempt is refused too. */
export class SongFileRefusedError extends ProposalChangedError {
  override message = 'The song path is not a regular file in its library';
}

/** Its file already has the fix: only Undo takes that back. */
export class ProposalAppliedError extends Error {
  override name = 'ProposalAppliedError';
  readonly code = 'proposal_applied';
  constructor() {
    super('This fix is already in the file. Use Undo to take it back.');
  }
}

/** The file may have been replaced, and nobody has looked yet. */
export function hasUnsettledPublication(
  candidate: Pick<Candidate, 'kind' | 'details'>,
): boolean {
  const receipt = candidate.details.fieldPublication as
    | { stagedFileHash?: string; completed?: boolean }
    | undefined;
  return candidate.kind === 'fields' && !!receipt?.stagedFileHash &&
    !receipt.completed;
}

const unsettledPublication = `(
  json_extract_string(details, '$.fieldPublication.stagedFileHash') IS NOT NULL
  AND json_extract_string(details, '$.fieldPublication.completed')
    IS DISTINCT FROM 'true')`;
const runningPublication = `EXISTS (
  SELECT 1 FROM lookup_jobs j WHERE j.plugin = 'core.unify'
    AND j.facts_hash = candidates.id AND j.state IN ('waiting', 'active'))`;
/** The writer's answer about the song file of an open proposal. One of an older
 * version holds until the next scan asks again. */
const currentRefusal = `SELECT a.reason FROM save_answers a
  JOIN file_identity i ON i.id = a.song_id
    AND i.size = a.size AND i.mtime_ms = a.mtime_ms
  WHERE a.song_id = candidates.entity_id AND a.reason IS NOT NULL
    AND candidates.entity_type = 'song' AND candidates.state = 'open'
    AND a.change = CASE candidates.kind
      WHEN 'fields' THEN 'fields:' || candidates.image_hash
      WHEN 'lyrics' THEN 'lyrics' END`;
/** Online lyrics are shown to listeners meanwhile, so only fixes are left out. */
const refusedFix = `(kind = 'fields' AND EXISTS (${currentRefusal})
  AND NOT ${runningPublication})`;
/** Its outcome is open: no scan may delete or replace such a proposal. */
const undecidedPublication = `${runningPublication} OR ${unsettledPublication}`;

export type LocalVersion = Pick<
  CandidateInput,
  'imageHash' | 'imageExt' | 'libraryId' | 'origin' | 'details'
>;
type ArtistPhotoClaim = Pick<CandidateInput, 'entityId' | 'imageHash'>;

export function artistPhotoCollision(
  artistId: string,
  imageHash: string,
  claims: readonly ArtistPhotoClaim[],
): string | undefined {
  return claims.find((claim) =>
    claim.imageHash === imageHash && claim.entityId !== artistId
  )?.entityId;
}

const projection = `id, entity_type AS entityType, entity_id AS entityId, kind,
  source, confidence, state, image_hash AS imageHash, image_ext AS imageExt,
  library_id AS libraryId, origin, details::VARCHAR AS details,
  epoch_ms(found_at) AS foundAtMs, epoch_ms(decided_at) AS decidedAtMs`;
const strongOpen = `state = 'open' AND confidence = 'strong'`;
const strongestOrder = 'found_at DESC, seq DESC';
const accepted = `state IN ('accepted', 'edited')`;
const acceptedOrder = 'decided_at DESC, seq DESC';

async function read(
  q: Reads,
  suffix: string,
  values?: string[],
): Promise<Candidate[]> {
  const rows = await q.all<Omit<Candidate, 'details'> & { details: string }>(
    `SELECT ${projection} FROM candidates ${suffix}`,
    values,
  );
  return rows.map((row) => ({ ...row, details: JSON.parse(row.details) }));
}

async function byId(q: Reads, id: string): Promise<Candidate | null> {
  return (await read(q, 'WHERE id = ?', [id]))[0] ?? null;
}

/** Job diagnostics can contain internal paths; only these texts are public. */
function publicationFailure(
  candidate: Candidate,
  error?: string | null,
  files?: ProposalFiles,
) {
  if (files?.waitingCount) {
    return `${files.changedCount} of ${files.songCount} songs have this cover. ${files.waitingCount} could not be read or saved. Try again later.`;
  }
  const refusal = markedTagRefusal(error);
  if (refusal) return tagRefusalText(refusal);
  if (candidate.kind === 'fields') {
    // Jobs of older versions kept no reason.
    if (error?.includes('Tag write changed an unrelated tag')) {
      return tagRefusalText('unrelated_tag');
    }
    if (error?.includes('The chosen tag values or proposal changed')) {
      return 'The file was not changed because its tags are different now.';
    }
    if (error?.includes('The song path is not a regular file')) {
      return 'The file was not changed because it is now a link, a folder or outside its library.';
    }
    if (error?.includes('The song file cannot be found')) {
      return 'The file was not found. Scan the library, then try again.';
    }
  }
  return 'Could not publish this proposal. See the server logs for details.';
}

const publicRefusal = (reason?: TagRefusal | null) =>
  reason ? { code: reason, message: tagRefusalReason(reason) } : null;

/** Files that move have their own list instead of a job. */
async function relocationStatuses(
  q: Reads,
  ids: string[],
): Promise<Map<string, PublicationStatus>> {
  if (!ids.length) return new Map();
  const rows = await q.all<
    & Pick<Relocation, 'id' | 'state' | 'wanted'>
    & { problem: string | null; updatedAtMs: number }
  >(
    `SELECT id, state, wanted, problem::VARCHAR AS problem,
      epoch_ms(changed_at) AS updatedAtMs
    FROM relocations WHERE id IN (${idSet(ids)})`,
  );
  const status = new Map<string, PublicationStatus>();
  for (const row of rows) {
    const problem: RelocationProblem | null = row.problem === null
      ? null
      : JSON.parse(row.problem);
    if (row.state === 'done' && !problem) continue;
    status.set(row.id, {
      state: row.state === 'done' ? 'failed' : 'pending',
      error: problem && {
        code: problem.code,
        message: relocationText(row, problem),
      },
      attempts: 1,
      updatedAtMs: row.updatedAtMs,
    });
  }
  return status;
}

/** Names can be accepted in these states: also after they were dismissed. */
const undecided: CandidateState[] = ['open', 'rejected'];

/** A move that ended decides the suggestion it came from. One that was refused
 * leaves it as it was. */
export async function decideNamesIn(
  q: Queries,
  id: string,
  wanted: Side,
  reached: Side,
): Promise<void> {
  if (wanted !== reached) return;
  await q.run(
    `UPDATE candidates SET state = ${
      esc(reached === 'new' ? 'accepted' : 'rejected')
    }, decided_at = now()${`, details = json_merge_patch(details, '{"isUndone":${
      reached === 'old' ? true : null
    }}')`} WHERE id = ${esc(id)} AND kind = 'path'`,
  );
}

async function withPublication(
  q: Reads,
  candidates: Candidate[],
): Promise<CandidateWithPublication[]> {
  if (!candidates.length) return [];
  const ids = candidates.map(({ id }) => id);
  const jobs = await q.all<{
    id: string;
    state: 'waiting' | 'active' | 'failed';
    attempts: number;
    updatedAtMs: number;
    lastError: string | null;
  }>(
    `SELECT c.id, j.state, j.attempts,
      epoch_ms(coalesce(j.updated_at, greatest(j.queued_at, j.started_at, j.finished_at))) AS updatedAtMs,
      j.last_error AS lastError
    FROM candidates c JOIN lookup_jobs j ON j.id = c.publication_job_id
    WHERE c.id IN (${ids.map(() => '?').join(', ')}) AND j.state <> 'done'`,
    ids,
  );
  const byCandidate = new Map(jobs.map((job) => [job.id, job]));
  const moves = await relocationStatuses(
    q,
    candidates.filter(({ kind }) => kind === 'path').map(({ id }) => id),
  );
  const files = await coverFiles(q, ids);
  const refusals = new Map(
    (await q.all<{ id: string; reason: TagRefusal | null }>(
      `SELECT id, (${currentRefusal}) AS reason FROM candidates
      WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    )).map(({ id, reason }) => [id, reason]),
  );
  return candidates.map((candidate) => {
    const job = byCandidate.get(candidate.id);
    const failed = job?.state === 'failed';
    return {
      ...candidate,
      publication: moves.get(candidate.id) ?? {
        state: failed ? 'failed' : job ? 'pending' : 'none',
        error: job?.state === 'waiting' && job.lastError === FILES_MOVING
          ? { code: 'files_moving', message: `${FILES_MOVING}.` }
          : failed
          ? {
            code: 'publication_failed',
            message: publicationFailure(
              candidate,
              job?.lastError,
              files.get(candidate.id),
            ),
          }
          : null,
        attempts: job?.attempts ?? 0,
        updatedAtMs: job?.updatedAtMs ?? null,
      },
      files: files.get(candidate.id) ?? null,
      refusal: publicRefusal(refusals.get(candidate.id)),
    };
  });
}

function candidateWhere(filters: CandidateFilters) {
  const columns = Object.entries({
    state: filters.state,
    kind: filters.kind,
    entity_type: filters.entityType,
    entity_id: filters.entityId,
  }).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const conditions = [
    ...columns.map(([column]) => `${column} = ?`),
    filters.refused ? refusedFix : `NOT ${refusedFix}`,
    ...(filters.decidedFromMs === undefined
      ? []
      : [`epoch_ms(decided_at) >= ${filters.decidedFromMs}`]),
    ...(filters.decidedToMs === undefined
      ? []
      : [`epoch_ms(decided_at) < ${filters.decidedToMs}`]),
  ];
  return {
    where: `WHERE ${conditions.join(' AND ')}`,
    values: columns.map(([, value]) => value),
  };
}

// Private helpers share the caller's transaction, never nest public operations.
async function artistPhotoClaims(
  q: Reads,
  imageHashes: readonly string[],
): Promise<ArtistPhotoClaim[]> {
  if (imageHashes.length === 0) return [];
  const hashes = imageHashes.map(esc).join(', ');
  // Match the per-artist display order before comparing hashes. A superseded
  // decision or open proposal cannot claim its old hash. Resolve ties in
  // pre-guard open data by artist ID, so refreshing a proposal cannot flip it.
  return await q.all<ArtistPhotoClaim>(`
    WITH photos AS (
      SELECT entity_id, image_hash, state, confidence, found_at, decided_at, seq
      FROM candidates WHERE entity_type = 'artist' AND kind = 'cover'
    ), accepted_owners AS (
      SELECT entity_id, image_hash
      FROM photos WHERE ${accepted}
      QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY ${acceptedOrder}) = 1
        AND image_hash IN (${hashes})
    ), open_owners AS (
      SELECT entity_id, image_hash FROM photos
      WHERE ${strongOpen}
        AND entity_id IN (SELECT entity_id FROM photos WHERE image_hash IN (${hashes}))
        AND entity_id NOT IN (SELECT entity_id FROM photos WHERE ${accepted})
      QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY ${strongestOrder}) = 1
        AND image_hash IN (${hashes})
    )
    SELECT entity_id AS entityId, image_hash AS imageHash
    FROM accepted_owners
    UNION
    SELECT min(entity_id), image_hash FROM open_owners
    WHERE image_hash NOT IN (SELECT image_hash FROM accepted_owners)
    GROUP BY image_hash
    ORDER BY entityId
  `);
}

/** The first cover of each entity which has one, in the given state and order. */
async function firstCovers(
  q: Reads,
  entityType: 'album' | 'artist',
  ids: readonly string[],
  state: string,
  order: string,
): Promise<Map<string, Candidate>> {
  if (ids.length === 0) return new Map();
  return new Map(
    (await read(
      q,
      `WHERE entity_type = ${esc(entityType)} AND kind = 'cover' AND ${state}
      AND entity_id IN (${ids.map(esc).join(', ')})
      QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY ${order}) = 1`,
    )).map((candidate) => [candidate.entityId, candidate]),
  );
}

const acceptedPhotos = (q: Reads, ids: readonly string[]) =>
  firstCovers(q, 'artist', ids, accepted, acceptedOrder);

/** An open photo is not shown while another artist claims the same picture. */
async function strongestOpenPhotos(q: Reads, ids: readonly string[]) {
  const photos = await firstCovers(
    q,
    'artist',
    ids,
    strongOpen,
    strongestOrder,
  );
  const claims = await artistPhotoClaims(q, [
    ...new Set([...photos.values()].map((photo) => photo.imageHash)),
  ]);
  for (const [id, { imageHash }] of photos) {
    if (artistPhotoCollision(id, imageHash, claims)) photos.delete(id);
  }
  return photos;
}

async function add(q: Queries, list: CandidateInput[]): Promise<Candidate[]> {
  const added: Candidate[] = [];
  for (const input of list) {
    // The same source/image is one proposal, including remembered rejections.
    const match = `entity_type = ${esc(input.entityType)} AND entity_id = ${
      esc(input.entityId)
    }
      AND kind = ${esc(input.kind)} AND source = ${
      esc(input.source)
    } AND image_hash = ${esc(input.imageHash)}`;
    if (
      (await q.all(`SELECT 1 FROM candidates WHERE ${match} LIMIT 1`)).length
    ) continue;
    const collision = input.entityType === 'artist' && input.kind === 'cover' &&
        input.confidence !== null
      ? artistPhotoCollision(
        input.entityId,
        input.imageHash,
        await artistPhotoClaims(q, [input.imageHash]),
      )
      : undefined;
    // Keep the bytes and proposal available for an explicit decision.
    const confidence = collision && input.confidence === 'strong'
      ? 'medium'
      : input.confidence;
    const details = collision
      ? { ...input.details, artistPhotoCollision: collision }
      : input.details ?? {};
    const id = await insertCandidate(q, { ...input, confidence, details });
    added.push(...await read(q, `WHERE id = ${esc(id)}`));
  }
  return added;
}

async function insertCandidate(
  q: Queries,
  input: CandidateInput,
): Promise<string> {
  const { confidence, details = {} } = input;
  const id = crypto.randomUUID();
  await q.run(`INSERT INTO candidates
      (id, entity_type, entity_id, kind, source, confidence, state,
       image_hash, image_ext, library_id, origin, found_at, details)
      VALUES (${esc(id)}, ${esc(input.entityType)}, ${esc(input.entityId)},
        ${esc(input.kind)}, ${esc(input.source)},
        ${confidence === null ? 'NULL' : esc(confidence)}, 'open',
        ${esc(input.imageHash)}, ${esc(input.imageExt)}, ${
    input.libraryId === null ? 'NULL' : esc(input.libraryId)
  },
        ${esc(input.origin)}, to_timestamp(${
    input.foundAtMs ?? Date.now()
  } / 1000.0),
        ${esc(JSON.stringify(details))})`);
  return id;
}

type Lookups = Pick<
  ReturnType<typeof createLookupsStore>,
  'enqueueIn' | 'lookAtIn'
>;

async function writeState(
  q: Queries,
  lookups: Lookups,
  id: string,
  state: CandidateState,
) {
  await q.run(
    `UPDATE candidates SET state = ${esc(state)},
    decided_at = ${state === 'open' ? 'NULL' : 'now()'} WHERE id = ${esc(id)}`,
  );
  const candidate = await byId(q, id);
  // Lyrics or a photo which are not shown any more may be missing again, and
  // another source was never asked while they were.
  if (candidate?.kind === 'lyrics') {
    await lookups.lookAtIn(q, { songs: [candidate.entityId] });
  } else if (candidate?.kind === 'cover' && candidate.entityType === 'artist') {
    await lookups.lookAtIn(q, { artists: [candidate.entityId] });
  }
  return candidate;
}

async function acceptInSlot(
  q: Queries,
  lookups: Lookups,
  id: string,
): Promise<CandidateWithPublication> {
  const candidate = await byId(q, id);
  if (!candidate) throw new CandidateNotFoundError();
  if (
    !(
      (candidate.entityType === 'album' || candidate.entityType === 'artist') &&
        candidate.kind === 'cover' ||
      candidate.entityType === 'song' && candidate.kind === 'lyrics'
    )
  ) throw new Error('Unifiable candidate not found');
  const [jobId] = await lookups.enqueueIn(q, [{
    plugin: 'core.unify',
    entityType: candidate.entityType,
    entityId: candidate.entityId,
    factsHash: candidate.id,
    mode: 'all',
  }]);
  if (!jobId) throw new PublicationPendingError();
  await q.run(
    `UPDATE candidates SET publication_job_id = ${esc(jobId)} WHERE id = ${
      esc(id)
    }`,
  );
  // What an earlier job reached says nothing about this one.
  await q.run(`DELETE FROM cover_results WHERE candidate_id = ${esc(id)}`);
  // Lyrics are confirmed only after publication. In particular an unsupported
  // native write must leave the choice open while its job reports failure.
  const written = (await writeState(
    q,
    lookups,
    id,
    candidate.kind === 'lyrics' ? 'open' : 'accepted',
  ))!;
  return (await withPublication(q, [written]))[0];
}

function sameLyricsCandidate(current: Candidate, expected: Candidate): boolean {
  return current.entityType === 'song' && current.kind === 'lyrics' &&
    current.entityId === expected.entityId &&
    current.libraryId === expected.libraryId &&
    current.imageHash === expected.imageHash &&
    isDeepStrictEqual(current.details.lyrics, expected.details.lyrics);
}

async function requireLyricsSelection(q: Queries, expected: Candidate) {
  const current = await byId(q, expected.id);
  if (
    !current || current.state === 'rejected' ||
    !sameLyricsCandidate(current, expected)
  ) {
    throw new Error('Lyrics choice changed during publication');
  }
}

async function requireFieldPublication(
  q: Queries,
  expected: Candidate,
  jobId: string,
) {
  const current = await byId(q, expected.id);
  const [binding] = await q.all<{ jobId: string }>(
    'SELECT publication_job_id AS jobId FROM candidates WHERE id = ?',
    [expected.id],
  );
  if (
    !current || current.kind !== 'fields' || current.entityType !== 'song' ||
    binding?.jobId !== jobId || !isDeepStrictEqual(current, expected)
  ) {
    throw new ProposalChangedError();
  }
  return current;
}

async function completeFieldPublication(q: Queries, current: Candidate) {
  const payload = current.details.fieldPublication as { direction: string };
  const details = {
    ...current.details,
    fieldPublication: { ...payload, completed: true },
  };
  await q.run(
    `UPDATE candidates SET state = ${
      esc(payload.direction === 'accept' ? 'accepted' : 'rejected')
    },
    decided_at = now(), details = ${esc(JSON.stringify(details))}
    WHERE id = ${esc(current.id)}`,
  );
}

/** One attempt whose outcome is open. A retry has the same content and can even
 * write the same bytes, so only its job tells it from the attempt before. */
export interface UnsettledPublication {
  candidate: Candidate;
  jobId: string | null;
}

async function unsettledPublicationOf(
  q: Queries,
  id: string,
): Promise<UnsettledPublication | 'pending' | 'settled'> {
  const candidate = await byId(q, id);
  if (!candidate || !hasUnsettledPublication(candidate)) return 'settled';
  if (
    (await withPublication(q, [candidate]))[0].publication.state === 'pending'
  ) return 'pending';
  const [{ jobId }] = await q.all<{ jobId: string | null }>(
    'SELECT publication_job_id AS jobId FROM candidates WHERE id = ?',
    [id],
  );
  return { candidate, jobId };
}

export function createCandidatesStore(engine: Engine, lookups: Lookups) {
  const accept = (id: string): Promise<CandidateWithPublication> =>
    atomic(engine, (q) => acceptInSlot(q, lookups, id));
  return {
    byId(id: string): Promise<Candidate | null> {
      return engine.exclusive((q) => byId(q, id));
    },
    ...bothWays(engine, (way) => ({
      proposal(id: string): Promise<CandidateWithPublication | null> {
        return way(async (q) =>
          (await withPublication(q, await read(q, 'WHERE id = ?', [id])))[0] ??
            null
        );
      },
      /** The photo which each artist shows unless a folder has one: the accepted
       * one, else the strongest open proposal. Artists without one have no entry. */
      shownArtistPhotos(
        ids: readonly string[],
      ): Promise<Map<string, Candidate>> {
        if (ids.length === 0) return Promise.resolve(new Map());
        return way(async (q) => {
          const decided = await acceptedPhotos(q, ids);
          const open = await strongestOpenPhotos(
            q,
            ids.filter((id) => !decided.has(id)),
          );
          return new Map([...decided, ...open]);
        });
      },
      strongestOpen(
        entityType: EntityType,
        entityId: string,
        kind: CandidateInput['kind'],
      ): Promise<Candidate | null> {
        return way(async (q) => {
          if (entityType === 'artist' && kind === 'cover') {
            return (await strongestOpenPhotos(q, [entityId])).get(entityId) ??
              null;
          }
          return (await read(
            q,
            `WHERE entity_type = ${esc(entityType)} AND entity_id = ${
              esc(entityId)
            }
          AND kind = ${esc(kind)} AND ${strongOpen}
          ORDER BY ${strongestOrder} LIMIT 1`,
          ))[0] ?? null;
        });
      },
      /** The strongest open cover proposal of each album which has one. */
      strongestOpenCovers(
        albumIds: readonly string[],
      ): Promise<Map<string, Candidate>> {
        if (albumIds.length === 0) return Promise.resolve(new Map());
        return way((q) =>
          firstCovers(q, 'album', albumIds, strongOpen, strongestOrder)
        );
      },
    })),
    page(options: PageWindow & CandidateFilters) {
      return engine.read(async (q) => {
        const { where, values } = candidateWhere(options);
        const [{ total }] = await q.all<{ total: bigint }>(
          `SELECT COUNT(*) AS total FROM candidates ${where}`,
          values,
        );
        const rows = await read(
          q,
          `${where} ORDER BY ${strongestOrder} ${pageWindowSql(options)}`,
          values,
        );
        return { rows: await withPublication(q, rows), total: Number(total) };
      });
    },
    reject(id: string): Promise<CandidateWithPublication | null> {
      return atomic(engine, async (q) => {
        const current = await byId(q, id);
        if (current?.kind === 'path') {
          if (
            (await relocationStatuses(q, [id])).get(id)?.state === 'pending'
          ) throw new PublicationPendingError();
          if (current.state === 'accepted') throw new ProposalChangedError();
        }
        if (current?.kind === 'fields') {
          if (
            (await withPublication(q, [current]))[0].publication.state ===
              'pending'
          ) {
            throw new PublicationPendingError();
          }
          if (current.state === 'accepted') throw new ProposalChangedError();
          if (hasUnsettledPublication(current)) {
            throw new ProposalAppliedError();
          }
        }
        const candidate = await writeState(q, lookups, id, 'rejected');
        return candidate ? (await withPublication(q, [candidate]))[0] : null;
      });
    },
    /** The decision and its durable work commit together, with no nested slot. */
    accept,
    acceptCover: accept,
    queueFieldPublication(
      expected: Candidate,
      payload: Record<string, unknown>,
    ): Promise<CandidateWithPublication> {
      return atomic(engine, async (q) => {
        const current = await byId(q, expected.id);
        if (!current) throw new CandidateNotFoundError();
        if (
          (await withPublication(q, [current]))[0].publication.state ===
            'pending'
        ) {
          throw new PublicationPendingError();
        }
        if (
          current.kind !== 'fields' || current.entityType !== 'song' ||
          !isDeepStrictEqual(current, expected)
        ) throw new ProposalChangedError();
        const [jobId] = await lookups.enqueueIn(q, [{
          plugin: 'core.unify',
          entityType: 'song',
          entityId: current.entityId,
          factsHash: current.id,
          mode: 'all',
        }]);
        if (!jobId) throw new PublicationPendingError();
        const details = {
          ...current.details,
          selectedFields: Object.keys(payload.after as object),
          fieldPublication: payload,
        };
        await q.run(`UPDATE candidates SET publication_job_id = ${esc(jobId)},
          details = ${esc(JSON.stringify(details))} WHERE id = ${
          esc(current.id)
        }`);
        return (await withPublication(q, [(await byId(q, current.id))!]))[0];
      });
    },
    stageFieldPublication(
      expected: Candidate,
      jobId: string,
      stagedFileHash: string,
    ): Promise<Candidate> {
      return atomic(engine, async (q) => {
        const current = await requireFieldPublication(q, expected, jobId);
        const details = {
          ...current.details,
          fieldPublication: {
            ...current.details.fieldPublication as object,
            stagedFileHash,
          },
        };
        await q.run(
          `UPDATE candidates SET details = ${esc(JSON.stringify(details))}
          WHERE id = ${esc(current.id)}`,
        );
        return (await byId(q, current.id))!;
      });
    },
    finishFieldPublication(expected: Candidate, jobId: string): Promise<void> {
      return atomic(engine, async (q) => {
        await completeFieldPublication(
          q,
          await requireFieldPublication(q, expected, jobId),
        );
      });
    },
    unsettledFieldPublications(): Promise<string[]> {
      return engine.exclusive(async (q) =>
        (await q.all<{ id: string }>(
          `SELECT id FROM candidates WHERE entity_type = 'song'
          AND kind = 'fields'
          AND ${unsettledPublication} AND NOT ${runningPublication}`,
        )).map((row) => row.id)
      );
    },
    unsettledFieldPublication(id: string) {
      return engine.exclusive((q) => unsettledPublicationOf(q, id));
    },
    /** The file has the values after all: finish what the failed job began.
     * False when this is no longer the attempt that was looked at. */
    recoverFieldPublication(seen: UnsettledPublication): Promise<boolean> {
      return atomic(engine, async (q) => {
        if (
          !isDeepStrictEqual(
            await unsettledPublicationOf(q, seen.candidate.id),
            seen,
          )
        ) return false;
        await completeFieldPublication(q, seen.candidate);
        if (seen.jobId) await completeFailedLookup(q, seen.jobId);
        return true;
      });
    },
    /** The receipt protects nothing any more; the values in it stay readable.
     * False when this is no longer the attempt that was looked at. */
    releaseFieldPublication(seen: UnsettledPublication): Promise<boolean> {
      return atomic(engine, async (q) => {
        if (
          !isDeepStrictEqual(
            await unsettledPublicationOf(q, seen.candidate.id),
            seen,
          )
        ) return false;
        const { stagedFileHash: _, ...receipt } = seen.candidate.details
          .fieldPublication as Record<string, unknown>;
        const details = {
          ...seen.candidate.details,
          fieldPublication: receipt,
        };
        await q.run(
          `UPDATE candidates SET details = ${esc(JSON.stringify(details))}
          WHERE id = ${esc(seen.candidate.id)}`,
        );
        return true;
      });
    },
    /** Recheck filesystem-validated authority, publish immutable selection and job
     * together. Reselection creates another payload, never edits a running job. */
    acceptLyricsSelection(
      original: Candidate,
      selection?: CandidateInput,
    ): Promise<CandidateWithPublication> {
      return atomic(engine, async (q) => {
        const current = await byId(q, original.id);
        if (!current) throw new CandidateNotFoundError();
        if (
          current.kind !== 'lyrics' ||
          current.entityType !== 'song' || !isDeepStrictEqual(current, original)
        ) throw new Error('Lyrics proposal changed before acceptance');
        let selected = current;
        if (selection) {
          if (
            (await withPublication(q, [current]))[0].publication.state ===
              'pending'
          ) {
            throw new PublicationPendingError();
          }
          if (
            selection.kind !== 'lyrics' || selection.entityType !== 'song' ||
            selection.entityId !== current.entityId ||
            selection.libraryId !== current.libraryId ||
            selection.source !== `selection:${current.id}` ||
            selection.details?.selectedFrom !== current.id
          ) throw new Error('Invalid lyrics selection provenance');
          await add(q, [selection]);
          selected = (await read(
            q,
            `WHERE entity_type = 'song'
            AND entity_id = ${esc(current.entityId)} AND kind = 'lyrics'
            AND source = ${esc(selection.source)}
            AND image_hash = ${esc(selection.imageHash)}`,
          ))[0];
          if (!isDeepStrictEqual(selected.details, selection.details)) {
            throw new Error('Stored lyrics selection differs');
          }
        }
        return await acceptInSlot(q, lookups, selected.id);
      });
    },
    assertLyricsSelectionCurrent(expected: Candidate): Promise<void> {
      return engine.exclusive((q) => requireLyricsSelection(q, expected));
    },
    /** Publication cannot resurrect a withdrawn or replaced lyrics selection.
     * The file had some of the chosen `texts` before, and they were archived one
     * by one: they are decided too, and only what was replaced stays open. */
    finishLyricsSelection(
      expected: Candidate,
      texts: readonly { imageHash: string; entry: unknown }[] = [],
    ): Promise<void> {
      return atomic(engine, async (q) => {
        await requireLyricsSelection(q, expected);
        const archived = await read(
          q,
          `WHERE ${openLocal('lyrics', 'song')}
          AND entity_id = ${esc(expected.entityId)}
          AND image_hash IN (${idSet(texts.map((text) => text.imageHash))})
          AND NOT ${runningPublication}`,
        );
        const kept = archived.filter(({ imageHash, details }) =>
          texts.some((text) =>
            text.imageHash === imageHash &&
            isDeepStrictEqual(
              (details.lyrics as { entry?: unknown } | undefined)?.entry,
              text.entry,
            )
          )
        );
        const ids = [expected.id, ...kept.map(({ id }) => id)];
        await q.run(
          `UPDATE candidates SET state = 'accepted', decided_at = now()
          WHERE id IN (${idSet(ids)})`,
        );
      });
    },
    /** What was decided for each of these songs: the last choice, with the texts
     * of it which the song had before, and all local versions dismissed. */
    decidedLyrics(
      songIds: readonly string[],
    ): Promise<Map<string, Candidate[]>> {
      if (songIds.length === 0) return Promise.resolve(new Map());
      return engine.exclusive(async (q) =>
        Map.groupBy(
          await read(
            q,
            `WHERE entity_type = 'song' AND kind = 'lyrics'
            AND (${accepted} OR state = 'rejected' AND source = 'local')
            AND entity_id IN (${idSet(songIds)})
            QUALIFY state = 'rejected'
              OR rank() OVER (PARTITION BY entity_id, state = 'rejected'
                ORDER BY decided_at DESC) = 1`,
          ),
          (candidate) => candidate.entityId,
        )
      );
    },
    addCandidates(list: CandidateInput[]): Promise<Candidate[]> {
      return atomic(engine, (q) => add(q, list));
    },
    /** One current cleanup proposal per song, preserving decisions and in-flight
     * immutable publications. Only observed songs enter this reconciliation. */
    reconcileFields(
      songId: string,
      suggestion?: CandidateInput,
    ): Promise<string[]> {
      return atomic(engine, async (q) => {
        const before = await read(
          q,
          `WHERE entity_type = 'song'
          AND entity_id = ${
            esc(songId)
          } AND kind = 'fields' AND state = 'open'`,
        );
        await q.run(
          `DELETE FROM candidates WHERE entity_type = 'song'
          AND entity_id = ${esc(songId)} AND kind = 'fields'
          AND source = 'cleanup' AND state = 'open'
          ${suggestion ? `AND image_hash <> ${esc(suggestion.imageHash)}` : ''}
          AND NOT (${undecidedPublication})`,
        );
        const pending = await read(
          q,
          `WHERE entity_type = 'song'
          AND entity_id = ${
            esc(songId)
          } AND kind = 'fields' AND state = 'open'`,
        );
        const added = suggestion && !pending.length
          ? await add(q, [suggestion])
          : [];
        return [
          ...before.filter((row) => !pending.some((p) => p.id === row.id)),
          ...added,
        ].map((row) => row.id);
      });
    },
    openFieldProposals(songId: string): Promise<string[]> {
      return engine.exclusive(async (q) =>
        (await read(
          q,
          `WHERE entity_type = 'song' AND entity_id = ? AND kind = 'fields'
          AND state = 'open'`,
          [songId],
        )).map((row) => row.id)
      );
    },
    /** The suggested names of a library's albums as they are now. A dismissed
     * one stays dismissed, but says what a yes after all would do. One that is
     * being decided stays as it is. */
    reconcileNames(
      libraryId: string,
      suggestions: readonly CandidateInput[],
      /** Albums which could not be looked at. */
      unknown: ReadonlySet<string> = new Set(),
    ): Promise<string[]> {
      return atomic(engine, async (q) => {
        const known = await read(
          q,
          `WHERE kind = 'path' AND library_id = ${esc(libraryId)}`,
        );
        const moving = await relocationStatuses(q, known.map(({ id }) => id));
        const wanted = new Map(suggestions.map((s) => [s.entityId, s]));
        const changed: string[] = [];
        for (const row of known) {
          if (
            !undecided.includes(row.state) || unknown.has(row.entityId)
          ) continue;
          if (moving.get(row.id)?.state === 'pending') {
            wanted.delete(row.entityId);
            continue;
          }
          const now = wanted.get(row.entityId);
          if (now?.imageHash === row.imageHash) {
            wanted.delete(row.entityId);
            const details = row.details.isUndone
              ? { ...now.details, isUndone: true }
              : now.details;
            if (isDeepStrictEqual(details, row.details)) continue;
            await q.run(
              `UPDATE candidates SET details = ${
                esc(JSON.stringify(details))
              }, origin = ${esc(now.origin)} WHERE id = ${esc(row.id)}`,
            );
          } else if (row.state === 'open') {
            await q.run(`DELETE FROM candidates WHERE id = ${esc(row.id)}`);
          } else continue;
          changed.push(row.id);
        }
        for (const now of wanted.values()) {
          changed.push(await insertCandidate(q, now));
        }
        return changed;
      });
    },
    /** The yes and its move are remembered together. */
    acceptNames(
      expected: Candidate,
      relocation: NewRelocation,
    ): Promise<CandidateWithPublication> {
      return atomic(engine, async (q) => {
        const current = await byId(q, expected.id);
        if (!current) throw new CandidateNotFoundError();
        const [now] = await withPublication(q, [current]);
        if (now.publication.state === 'pending') {
          throw new PublicationPendingError();
        }
        if (
          !undecided.includes(current.state) ||
          !isDeepStrictEqual(current, expected)
        ) throw new ProposalChangedError();
        await addRelocationIn(q, relocation);
        return (await withPublication(q, [current]))[0];
      });
    },
    /** What the open tag fixes of a library's songs would change. */
    openFieldChanges(): Promise<Map<string, string[]>> {
      return engine.exclusive(async (q) =>
        new Map(
          (await q.all<{ id: string; fields: string[] }>(
            `SELECT entity_id AS id, json_keys(details, '$.fields') AS fields
            FROM candidates WHERE entity_type = 'song' AND kind = 'fields'
              AND state = 'open'`,
          )).map(({ id, fields }) => [id, fields ?? []]),
        )
      );
    },
    /** Songs with an open cleanup proposal, read once for a whole scan. */
    openFieldSongs(): Promise<Set<string>> {
      return engine.exclusive(async (q) =>
        new Set(
          (await q.all<{ id: string }>(
            `SELECT DISTINCT entity_id AS id FROM candidates
            WHERE entity_type = 'song' AND kind = 'fields'
              AND source = 'cleanup' AND state = 'open'`,
          )).map((row) => row.id),
        )
      );
    },
    /** A song that left the catalog has no file to fix. Decided proposals keep
     * their history, and a returning file is read and suggested again. */
    withdrawMissingFields(): Promise<string[]> {
      return atomic(engine, async (q) => {
        const missing = `entity_type = 'song' AND kind = 'fields'
          AND source = 'cleanup' AND state = 'open'
          AND NOT EXISTS (SELECT 1 FROM files WHERE files.id = candidates.entity_id)
          AND NOT (${undecidedPublication})`;
        const rows = await q.all<{ id: string }>(
          `SELECT id FROM candidates WHERE ${missing}`,
        );
        if (rows.length) await q.run(`DELETE FROM candidates WHERE ${missing}`);
        return rows.map((row) => row.id);
      });
    },
    candidatesFor(
      entityType: EntityType,
      entityId: string,
    ): Promise<Candidate[]> {
      return engine.exclusive((q) =>
        read(
          q,
          `WHERE entity_type = ${esc(entityType)} AND entity_id = ${
            esc(entityId)
          } ORDER BY found_at, seq`,
        )
      );
    },
    /** The strongest open lyrics proposal of each song which has one. */
    strongestOpenLyrics(
      songIds: readonly string[],
    ): Promise<Map<string, Candidate>> {
      if (songIds.length === 0) return Promise.resolve(new Map());
      return engine.exclusive(async (q) =>
        new Map(
          (await read(
            q,
            `WHERE entity_type = 'song' AND kind = 'lyrics' AND ${strongOpen}
            AND entity_id IN (${idSet(songIds)})
            QUALIFY row_number() OVER (PARTITION BY entity_id
              ORDER BY ${strongestOrder}) = 1`,
          )).map((candidate) => [candidate.entityId, candidate]),
        )
      );
    },
    /** The photo which someone accepted for each of these artists. */
    acceptedArtistPhotos(
      ids: readonly string[],
    ): Promise<Map<string, Candidate>> {
      if (ids.length === 0) return Promise.resolve(new Map());
      return engine.exclusive((q) => acceptedPhotos(q, ids));
    },
    setState(id: string, state: CandidateState): Promise<Candidate | null> {
      return atomic(engine, (q) => writeState(q, lookups, id, state));
    },
    /** Archived pictures remain selectable after scan reconciles live conflicts. */
    preserveLocal(
      albumId: string,
      versions: LocalVersion[],
      kind: 'cover' | 'lyrics' = 'cover',
      targetType?: EntityType,
    ): Promise<void> {
      const entityType = targetType ?? (kind === 'lyrics' ? 'song' : 'album');
      return atomic(engine, async (q) => {
        await add(
          q,
          versions.map((version) => ({
            ...version,
            entityType,
            entityId: albumId,
            kind,
            source: 'local',
            confidence: null,
            details: { ...version.details, preserved: true },
          })),
        );
        for (const version of versions) {
          const rows = await read(
            q,
            `WHERE entity_type = ${esc(entityType)} AND entity_id = ${
              esc(albumId)
            }
            AND kind = ${esc(kind)} AND source = 'local' AND image_hash = ${
              esc(version.imageHash)
            }`,
          );
          for (const row of rows) {
            const backups = [
              ...(Array.isArray(row.details.backups)
                ? row.details.backups
                : []),
            ];
            if (
              kind === 'lyrics' && version.details?.lyrics !== undefined &&
              !backups.some((backup) =>
                JSON.stringify(backup) ===
                  JSON.stringify(version.details!.lyrics)
              )
            ) backups.push(version.details.lyrics);
            await q.run(
              `UPDATE candidates SET details = ${
                esc(
                  JSON.stringify({
                    ...row.details,
                    preserved: true,
                    ...(kind === 'lyrics' ? { backups } : {}),
                  }),
                )
              }
              WHERE id = ${esc(row.id)}`,
            );
          }
        }
      });
    },
    /** Which entities of this type have an open local proposal. */
    openLocal(
      kind: 'cover' | 'lyrics',
      entityType: EntityType,
    ): Promise<Set<string>> {
      return engine.exclusive(async (q) =>
        new Set(
          (await q.all<{ id: string }>(
            `SELECT DISTINCT entity_id AS id FROM candidates
            WHERE ${openLocal(kind, entityType)}`,
          )).map((row) => row.id),
        )
      );
    },
    /** The current local versions of each entity become its open proposals.
     * Other entities and earlier decisions stay as they are. `signal` ends it
     * between two parts, and after the last one what would follow it. `changed`
     * gets the proposals which a stored part added, changed or withdrew. */
    async reconcileLocal(
      kind: 'cover' | 'lyrics',
      entityType: EntityType,
      entities: readonly { id: string; versions: LocalVersion[] }[],
      signal?: AbortSignal,
      changed?: (ids: string[]) => void,
    ): Promise<void> {
      for (let at = 0; at < entities.length; at += LOCAL_ENTITIES) {
        const part = entities.slice(at, at + LOCAL_ENTITIES);
        const ids = await atomic(engine, async (q) => {
          signal?.throwIfAborted();
          return await reconcileLocal(q, kind, entityType, part);
        });
        changed?.(ids);
      }
      signal?.throwIfAborted();
    },
  };
}

/** Entities whose local proposals are reconciled in one slot. */
const LOCAL_ENTITIES = 500;

const openLocal = (kind: 'cover' | 'lyrics', entityType: EntityType) =>
  `entity_type = ${esc(entityType)} AND kind = ${esc(kind)}
    AND source = 'local' AND state = 'open'`;

async function reconcileLocal(
  q: Queries,
  kind: 'cover' | 'lyrics',
  entityType: EntityType,
  entities: readonly { id: string; versions: LocalVersion[] }[],
): Promise<string[]> {
  const changed = new Set<string>();
  const change = async (sql: string) => {
    for (const { id } of await q.all<{ id: string }>(sql)) changed.add(id);
  };
  const rows = entities.flatMap(({ id, versions }) =>
    versions.filter((version, at) =>
      versions.findIndex((v) => v.imageHash === version.imageHash) === at
    ).map((version) => ({
      id: crypto.randomUUID(),
      entity_id: id,
      image_hash: version.imageHash,
      image_ext: version.imageExt,
      library_id: version.libraryId,
      origin: version.origin,
      details: JSON.stringify(version.details ?? {}),
    }))
  );
  const sets = await rowSets(q, ['candidates']);
  await sets.stage('local_versions', 'candidates', [
    'id',
    'entity_id',
    'image_hash',
    'image_ext',
    'library_id',
    'origin',
    'details',
  ]);
  await sets.fill('local_versions', 'candidates', rows);
  const same = `versions.entity_id = candidates.entity_id
    AND versions.image_hash = candidates.image_hash`;
  const preserved = `json_extract_string(details, '$.preserved')
    IS NOT DISTINCT FROM 'true'`;
  // Open-until-published lyrics choices are protected by their durable job.
  const requested = kind === 'lyrics'
    ? `EXISTS (SELECT 1 FROM lookup_jobs j WHERE j.plugin = 'core.unify'
        AND j.facts_hash = candidates.id AND j.state IN ('waiting', 'active'))`
    : 'false';
  await change(
    `DELETE FROM candidates WHERE ${openLocal(kind, entityType)}
      AND entity_id IN (${idSet(entities.map(({ id }) => id))})
      AND NOT ${requested} AND NOT (${preserved})
      AND NOT EXISTS (SELECT 1 FROM local_versions versions WHERE ${same})
      RETURNING id`,
  );
  // Refresh live references after a move without changing a decision or its history.
  await change(`UPDATE candidates SET origin = versions.origin,
      library_id = versions.library_id, image_ext = versions.image_ext
    FROM local_versions versions
    WHERE ${openLocal(kind, entityType)} AND ${same}
      AND (candidates.origin IS DISTINCT FROM versions.origin
        OR candidates.library_id IS DISTINCT FROM versions.library_id
        OR candidates.image_ext IS DISTINCT FROM versions.image_ext)
    RETURNING candidates.id`);
  if (kind === 'lyrics') {
    await change(`UPDATE candidates SET details = versions.details
      FROM local_versions versions
      WHERE ${openLocal(kind, entityType)} AND ${same}
        AND NOT ${requested}
        AND json_extract_string(candidates.details, '$.preserved')
          IS DISTINCT FROM 'true'
        AND candidates.details IS DISTINCT FROM versions.details
      RETURNING candidates.id`);
  }
  // The same version is one proposal, including remembered rejections.
  await change(
    `INSERT INTO candidates (id, entity_type, entity_id, kind, source,
      state, image_hash, image_ext, library_id, origin, found_at, details)
    SELECT id, ${esc(entityType)}, entity_id, ${esc(kind)}, 'local', 'open',
      image_hash, image_ext, library_id, origin,
      to_timestamp(${Date.now()} / 1000.0), details
    FROM local_versions versions
    WHERE NOT EXISTS (SELECT 1 FROM candidates
      WHERE entity_type = ${esc(entityType)} AND kind = ${esc(kind)}
        AND source = 'local' AND ${same})
    ORDER BY versions.rowid
    RETURNING id`,
  );
  await q.run('DROP TABLE local_versions');
  return [...changed];
}

/** Link existing durable work on upgrade, then track the exact accepted job.
 * An older failed job must not reappear when lookup housekeeping purges success. */
export async function migrateProposalPublication(q: Queries): Promise<void> {
  await q.run(
    'ALTER TABLE candidates ADD COLUMN IF NOT EXISTS publication_job_id VARCHAR',
  );
  await q.run(`UPDATE candidates c SET publication_job_id = latest.id
    FROM (SELECT id, facts_hash, state, finished_at FROM lookup_jobs
      WHERE plugin = 'core.unify'
      QUALIFY row_number() OVER (PARTITION BY facts_hash ORDER BY seq DESC) = 1) latest
    WHERE c.id = latest.facts_hash AND (latest.state <> 'failed'
      OR c.decided_at IS NULL OR latest.finished_at >= c.decided_at)`);
}

/** DuckDB cannot alter a CHECK constraint. Upgrade the kept table atomically
 * using its canonical DDL, preserving every row, decision and sequence value. */
export async function upgradeCandidates(q: Queries, schema: string) {
  const constraints = await q.all<
    {
      constraint_text: string;
      constraint_type: string;
      constraint_column_names: string[];
    }
  >(
    `SELECT constraint_text, constraint_type, constraint_column_names FROM duckdb_constraints() WHERE table_name = 'candidates'`,
  );
  if (
    !constraints.some((row) =>
      (row.constraint_type === 'CHECK' &&
        row.constraint_text.includes('kind') &&
        !row.constraint_text.includes('path')) ||
      (row.constraint_type === 'NOT NULL' &&
        row.constraint_column_names.includes('library_id'))
    )
  ) return;
  const definition = schema.split(';').find((sql) =>
    /CREATE TABLE IF NOT EXISTS candidates\s*\(/.test(sql)
  );
  if (!definition) throw new Error('Missing canonical candidates schema');
  await q.run('BEGIN TRANSACTION');
  try {
    await q.run('ALTER TABLE candidates RENAME TO candidates_before_lyrics');
    await q.run(definition);
    // Columns which came with later migrations.
    const columns = (table: string) =>
      q.all<{ name: string; type: string }>(
        `SELECT column_name AS name, data_type AS type FROM duckdb_columns()
        WHERE table_name = '${table}' ORDER BY column_index`,
      );
    const own = new Set((await columns('candidates')).map(({ name }) => name));
    for (const { name, type } of await columns('candidates_before_lyrics')) {
      if (own.has(name)) continue;
      await q.run(`ALTER TABLE candidates ADD COLUMN ${name} ${type}`);
    }
    await q.run(
      'INSERT INTO candidates BY NAME SELECT * FROM candidates_before_lyrics',
    );
    await q.run('DROP TABLE candidates_before_lyrics');
    await q.run('COMMIT');
  } catch (error) {
    await q.run('ROLLBACK');
    throw error;
  }
}
