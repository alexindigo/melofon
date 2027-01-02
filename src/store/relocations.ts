// Albums whose files get other names: what was planned, and on which side each
// file is now. A song's row and its path in the catalog change together, so the
// catalog always has a name that exists. The rows stay, since an undo has no
// time limit.
import { atomic, type Engine, esc, type Queries } from './engine.ts';
import type { MovedCatalogFile } from './catalog.ts';
import { rowSets } from './row-sets.ts';

/** Before the move, or after it. */
export type Side = 'old' | 'new';
export const otherSide = (side: Side): Side => side === 'old' ? 'new' : 'old';

export type MovedFileKind = 'song' | 'lyrics' | 'picture';
/** Paths are relative to the library. */
export interface MovedFile {
  kind: MovedFileKind;
  songId: string | null;
  old: string;
  new: string;
  /** Where the file is, as far as the catalog and everybody else know. */
  side: Side;
}
/** Owner, group and permissions of a folder. */
export interface FolderAccess {
  uid: number;
  gid: number;
  mode: number;
}
export interface MovedFolder {
  path: string;
  access: FolderAccess;
}
/** The folders which exist on one side only. Each is made when files go to its
 * side, and removed when they leave it, if nothing else is in it. */
export type MovedFolders = Record<Side, MovedFolder[]>;

export type RelocationProblemCode =
  | 'library_unavailable'
  | 'library_read_only'
  | 'file_changed'
  | 'file_missing'
  | 'file_exists'
  | 'links_unsupported'
  | 'folder_access'
  /** Tags or files changed between the yes and the move. */
  | 'suggestion_changed'
  | 'failed';
export interface RelocationProblem {
  code: RelocationProblemCode;
  path: string | null;
}

export interface Relocation {
  id: string;
  /** Another one each time that somebody asks for a move or its undo. Whoever
   * works on an earlier request can't change a later one. */
  request: string;
  albumId: string;
  libraryId: string;
  /** The side which somebody asked for. */
  wanted: Side;
  /** Where the files go now: there, or back when that is not possible. */
  target: Side;
  /** `waiting`: nothing was touched yet. `moving`: files can be on both sides. */
  state: 'waiting' | 'moving' | 'done';
  folders: MovedFolders;
  /** Folders may be made although they can't get the access of their model. */
  otherAccess: boolean;
  /** Why the last attempt did not get to its side. */
  problem: RelocationProblem | null;
  files: MovedFile[];
}
type Requested = Pick<Relocation, 'id' | 'request'>;
export type NewRelocation =
  & Pick<
    Relocation,
    'id' | 'albumId' | 'libraryId' | 'otherAccess'
  >
  & { files: Omit<MovedFile, 'side'>[] };

interface Owners {
  moveFileIn(q: Queries, file: MovedCatalogFile): Promise<void>;
  /** Songs whose files have moved, or have been brought back. */
  lookAtMovedIn(q: Queries, songIds: readonly string[]): Promise<void>;
  /** Saves which waited for the end of a move. */
  releaseSavesIn(q: Queries): Promise<void>;
  /** The suggestion which a finished move came from. */
  decideNamesIn(q: Queries, id: string, wanted: Side, reached: Side): Promise<
    void
  >;
}

const text = (value: unknown) =>
  value === null ? 'NULL' : esc(JSON.stringify(value));

async function read(q: Queries, id: string): Promise<Relocation | null> {
  const [row] = await q.all<
    Omit<Relocation, 'folders' | 'problem' | 'files'> & {
      folders: string;
      problem: string | null;
    }
  >(
    `SELECT id, seq::VARCHAR AS request, album_id AS "albumId",
      library_id AS "libraryId", wanted, target,
      state, folders::VARCHAR AS folders, other_access AS "otherAccess",
      problem::VARCHAR AS problem
    FROM relocations WHERE id = ?`,
    [id],
  );
  if (!row) return null;
  return {
    ...row,
    folders: JSON.parse(row.folders),
    problem: row.problem === null ? null : JSON.parse(row.problem),
    files: await q.all<MovedFile>(
      `SELECT kind, song_id AS "songId", old_path AS "old", new_path AS "new",
        side FROM file_moves WHERE relocation_id = ? ORDER BY position`,
      [id],
    ),
  };
}

async function required(q: Queries, id: string): Promise<Relocation> {
  const relocation = await read(q, id);
  if (!relocation) throw new Error('Unknown relocation');
  return relocation;
}

/** As it is now, if it is still the same request. */
async function unlessReplaced(
  q: Queries,
  { id, request }: Requested,
): Promise<Relocation | null> {
  const now = await read(q, id);
  return now?.request === request ? now : null;
}

/** As it is now, if it is still the same request and has not ended. */
async function underWay(q: Queries, requested: Requested) {
  const now = await unlessReplaced(q, requested);
  return now?.state === 'moving' ? now : null;
}

async function addFiles(
  q: Queries,
  id: string,
  first: number,
  files: readonly MovedFile[],
) {
  await (await rowSets(q, ['file_moves'])).append(
    'file_moves',
    files.map((file, index) => ({
      relocation_id: id,
      position: first + index,
      kind: file.kind,
      song_id: file.songId,
      old_path: file.old,
      new_path: file.new,
      side: file.side,
    })),
  );
}

/** Nothing has moved, and nothing will before the files were checked. An
 * earlier attempt that moved nothing makes room. */
/** Somebody else's yes or undo came first. */
export class RelocationBusyError extends Error {
  override name = 'RelocationBusyError';
  readonly code = 'publication_pending';
  constructor() {
    super('These files have moved or are moving');
  }
}

export async function addRelocationIn(
  q: Queries,
  { id, albumId, libraryId, otherAccess, files }: NewRelocation,
): Promise<void> {
  const earlier = await read(q, id);
  // One that turned back can have a file which vanished on the new side.
  if (earlier && (earlier.state !== 'done' || earlier.target === 'new')) {
    throw new RelocationBusyError();
  }
  await removeIn(q, id);
  await q.run(
    `INSERT INTO relocations (id, album_id, library_id, wanted, target,
      state, folders, other_access, changed_at)
    VALUES (${esc(id)}, ${esc(albumId)}, ${esc(libraryId)}, 'new',
      'new', 'waiting', '{"old":[],"new":[]}', ${otherAccess}, now())`,
  );
  await addFiles(q, id, 0, files.map((file) => ({ ...file, side: 'old' })));
}

async function removeIn(q: Queries, id: string) {
  await q.run(`DELETE FROM file_moves WHERE relocation_id = ${esc(id)}`);
  await q.run(`DELETE FROM relocations WHERE id = ${esc(id)}`);
}

export function createRelocationsStore(engine: Engine, owners: Owners) {
  return {
    get(id: string): Promise<Relocation | null> {
      return engine.exclusive((q) => read(q, id));
    },
    add(relocation: NewRelocation): Promise<void> {
      return atomic(engine, (q) => addRelocationIn(q, relocation));
    },
    /** Files found since somebody said yes. Nothing has moved yet. Null when it
     * does not wait any more: `cancelWaiting` came first. */
    addFiles(
      requested: Requested,
      also: readonly Omit<MovedFile, 'side'>[],
    ): Promise<Relocation | null> {
      return atomic(engine, async (q) => {
        const relocation = await unlessReplaced(q, requested);
        if (relocation?.state !== 'waiting') return null;
        const { id, files } = relocation;
        await addFiles(
          q,
          id,
          files.length,
          also.map((file) => ({ ...file, side: 'old' })),
        );
        return await required(q, id);
      });
    },
    /** Those which have not begun stay as they are. Returns their ids. */
    cancelWaiting(): Promise<string[]> {
      return atomic(engine, async (q) => {
        const waiting = await q.all<{ id: string; wanted: Side }>(
          `SELECT id, wanted FROM relocations WHERE state = 'waiting'
          ORDER BY seq`,
        );
        for (const { id, wanted } of waiting) {
          if (wanted === 'new') await removeIn(q, id);
          else {
            await q.run(`UPDATE relocations SET wanted = 'new', target = 'new',
              state = 'done', changed_at = now() WHERE id = ${esc(id)}`);
          }
        }
        return waiting.map(({ id }) => id);
      });
    },
    /** Whether this request has begun and nobody has ended or replaced it. It is
     * asked for every file, so it reads none of them. */
    isUnderWay({ id, request }: Requested): Promise<boolean> {
      return engine.exclusive(async (q) =>
        (await q.all(
          `SELECT 1 FROM relocations WHERE id = ${esc(id)}
            AND seq::VARCHAR = ${esc(request)} AND state = 'moving'`,
        )).length > 0
      );
    },
    /** All files should go to `target` again. `also` are files which came into
     * the album's folder meanwhile and belong to it. */
    addReturn(
      id: string,
      target: Side,
      otherAccess: boolean,
      also: readonly Omit<MovedFile, 'side'>[] = [],
    ): Promise<void> {
      return atomic(engine, async (q) => {
        const { state, files } = await required(q, id);
        if (state !== 'done') throw new RelocationBusyError();
        await q.run(
          `UPDATE relocations SET wanted = ${esc(target)},
            target = ${esc(target)}, state = 'waiting',
            seq = nextval('relocation_seq'),
            other_access = ${otherAccess}, problem = NULL, changed_at = now()
          WHERE id = ${esc(id)}`,
        );
        await addFiles(
          q,
          id,
          files.length,
          also.map((file) => ({ ...file, side: otherSide(target) })),
        );
      });
    },
    /** Those which wait or were interrupted, in the order they came. */
    unfinished(): Promise<string[]> {
      return engine.exclusive(async (q) =>
        (await q.all<{ id: string }>(
          `SELECT id FROM relocations WHERE state <> 'done' ORDER BY seq`,
        )).map((row) => row.id)
      );
    },
    /** From now on files can be on both sides. The folders are known before the
     * first one is made or removed. Null when it does not wait any more. */
    begin(
      requested: Requested,
      folders: MovedFolders,
    ): Promise<Relocation | null> {
      return atomic(engine, async (q) => {
        if (!await unlessReplaced(q, requested)) return null;
        const { id } = requested;
        await q.run(
          `UPDATE relocations SET state = 'moving', folders = ${text(folders)},
            changed_at = now() WHERE id = ${esc(id)} AND state = 'waiting'`,
        );
        const relocation = await read(q, id);
        return relocation?.state === 'moving' ? relocation : null;
      });
    },
    /** The other side is the one to reach now. Null for another request. */
    turnBack(
      requested: Requested,
      problem: RelocationProblem,
    ): Promise<Relocation | null> {
      return atomic(engine, async (q) => {
        const relocation = await underWay(q, requested);
        if (!relocation) return null;
        const { id, target } = relocation;
        await q.run(
          `UPDATE relocations SET target = ${esc(otherSide(target))},
            problem = ${text(problem)}, changed_at = now() WHERE id = ${
            esc(id)
          }`,
        );
        return await required(q, id);
      });
    },
    /** One file has its name on the other side now, for the catalog as well.
     * False for another request. */
    fileMoved(
      requested: Requested,
      position: number,
      libraryPath: string,
    ): Promise<boolean> {
      return atomic(engine, async (q) => {
        const relocation = await underWay(q, requested);
        if (!relocation) return false;
        const { id, libraryId, target, files } = relocation;
        const file = files[position];
        if (file.side === target) return true;
        await owners.moveFileIn(q, {
          libraryId,
          libraryPath,
          songId: file.songId,
          kind: file.kind,
          from: file[file.side],
          to: file[target],
        });
        await q.run(
          `UPDATE file_moves SET side = ${esc(target)}
          WHERE relocation_id = ${esc(id)} AND position = ${position}`,
        );
        return true;
      });
    },
    /** Whether a move in this library, or of this album, has begun and not ended.
     * While nobody has the turn for writing, that is an interrupted one. */
    isMoving(
      where: { libraryId: string } | { albumId: string } | null,
    ): Promise<boolean> {
      const only = !where
        ? ''
        : 'libraryId' in where
        ? `AND library_id = ${esc(where.libraryId)}`
        : `AND album_id = ${esc(where.albumId)}`;
      return engine.exclusive(async (q) =>
        (await q.all(
          `SELECT 1 FROM relocations WHERE state = 'moving' ${only} LIMIT 1`,
        )).length > 0
      );
    },
    /** All files are on this side. A problem says why it is not the one that
     * somebody wanted. False when it has ended already, was taken back,
     * or was asked for anew. */
    finish(
      requested: Requested,
      side: Side,
      problem: RelocationProblem | null,
    ): Promise<boolean> {
      return atomic(engine, async (q) => {
        const relocation = await unlessReplaced(q, requested);
        if (!relocation || relocation.state === 'done') return false;
        const { id, wanted, state, files } = relocation;
        await q.run(
          `UPDATE relocations SET state = 'done', target = ${esc(side)},
            problem = ${text(problem)},
            changed_at = now() WHERE id = ${esc(id)}`,
        );
        await owners.decideNamesIn(q, id, wanted, side);
        if (state !== 'moving') return true;
        await owners.releaseSavesIn(q);
        await owners.lookAtMovedIn(
          q,
          [...new Set(files.flatMap(({ songId }) => songId ?? []))],
        );
        return true;
      });
    },
    /** Still unfinished: it is tried again before the next scan. */
    stopped(requested: Requested, problem: RelocationProblem): Promise<void> {
      return atomic(engine, async (q) => {
        if (!await underWay(q, requested)) return;
        await q.run(
          `UPDATE relocations SET problem = ${text(problem)}, changed_at = now()
          WHERE id = ${esc(requested.id)}`,
        );
      });
    },
  };
}
