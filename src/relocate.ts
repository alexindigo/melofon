// Moves the files of an album to other names within their library, and back.
// Each file gets its new name first, then the catalog follows, then the old
// name goes. Whatever stops this in between, every file has a name that the
// catalog knows, and the next start or scan goes on from the stored rows.
import { basename, dirname, extname, join, relative } from 'node:path';
import {
  accessOf,
  addName,
  clearLeftAside,
  clearTrials,
  foldersOf,
  hasMovingFolder,
  isRefusal,
  labelsAside,
  libraryTrials,
  makeFolders,
  mayRemove,
  movingFolder,
  removeEmptyFolders,
  removeName,
  syncFolder,
  type TrialProblem,
  twinOf,
} from './file-names.ts';
import { isArtistFile, isCoverFile } from './images.ts';
import {
  type LibraryFile,
  type LibraryFiles,
  LibraryGoneError,
  lifeOf,
  unlessEnded,
  withFiles,
} from './library-files.ts';
import { LibrarySourcesChanged } from './library-errors.ts';
import { type Log, scopedLog } from './logging.ts';
import { sidecarsAmong } from './lyrics.ts';
import type { Media } from './media.ts';
import { pathKey } from './naming.ts';
import { isClosing, isStop } from './operations.ts';
import type { KnownFile, LibraryRow } from './store/catalog.ts';
import type { Store } from './store/index.ts';
import {
  type MovedFile,
  type MovedFolder,
  type MovedFolders,
  type NewRelocation,
  otherSide,
  type Relocation,
  type RelocationProblem,
  type RelocationProblemCode,
  type Side,
} from './store/relocations.ts';
import type { Turn } from './turn.ts';

/** This one file or folder is in the way. Nothing was done to it. */
class Blocked extends Error {
  override name = 'Blocked';
  constructor(readonly code: RelocationProblemCode, readonly path: string) {
    super(`${code}: ${path}`);
  }
}

/** Somebody has asked anew since, or another attempt has ended this. */
class Replaced extends Error {}

/** A save into files of a library. */
export interface LibrarySave {
  /** None for what is in no library. What a move can change is found out when
   * its turn has come. */
  libraryId: string | null | (() => Promise<string | null>);
  /** Only for what belongs to a whole album. */
  albumId: string | null;
  work(): Promise<void>;
  /** Files are still between two places, and nothing was saved. It is told in
   * the same turn, so that the end of the move can't slip in between. */
  refused(): Promise<void>;
}

/** Points at which a test can stop the process. */
export type RelocationStep =
  | 'begun'
  | 'folders made'
  | 'named'
  | 'recorded'
  | 'aside'
  | 'removed'
  | 'folders removed'
  | 'turned back';

type Checked =
  | { folders: MovedFolders }
  | { problem: RelocationProblem }
  | 'nothing to move';

/** How an attempt came out. `cancelled`: somebody took it back before it began,
 * or has asked anew. `interrupted`: its library has another folder now.
 * `unknown`: not even that it failed can be said. */
type Outcome = Relocation | 'cancelled' | 'interrupted' | 'unknown';

/** Something in the way is only met with all names in order. Any other failure
 * can have come between two names of a file. */
const isUnclear = ({ state, problem }: Relocation) =>
  state === 'moving' && problem?.code !== 'file_exists' &&
  problem?.code !== 'file_changed';

/** A library that is read-only has no single file in the way. */
const trialProblem = (code: TrialProblem, path: string): RelocationProblem => ({
  code,
  path: code === 'library_read_only' ? null : path,
});

/** Folders by the places in them, each once, the outermost first. */
function relativeFolders(root: string, paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths.flatMap((path) =>
        foldersOf(root, join(root, path)).map((folder) =>
          relative(root, folder)
        )
      ),
    ),
  ].sort((a, b) => a.split('/').length - b.split('/').length);
}

export function createRelocations(options: {
  store: Pick<Store, 'catalog' | 'relocations'>;
  media: {
    fingerprint(file: LibraryFile): ReturnType<Media['fingerprint']>;
  };
  /** Everything that changes files of the library, one at a time. */
  writes: Turn;
  /** Making and removing folders, shared with uploads, by library folder. The
   * signal ends the wait for it. */
  folders: <T>(
    root: string,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  /** Files arrived in or left these folders of a library. */
  moved?: (libraryId: string, folders: string[]) => Promise<void>;
  /** These interrupted moves have come to an end. */
  finished?: (ids: string[]) => void;
  /** Looks again at what somebody said yes to. `changed` when it would be
   * another suggestion now; otherwise what has to go along by now. */
  current?: (
    relocation: Relocation,
    files: LibraryFiles,
  ) => Promise<'changed' | Omit<MovedFile, 'side'>[]>;
  log?: Log;
  step?: (step: RelocationStep) => Promise<void>;
  /** Keeps a folder's entries through a power failure. */
  sync?: (files: LibraryFiles, folder: string) => Promise<void>;
  /** What the file system and this process can do, found out by trying. */
  trials?: Partial<typeof libraryTrials>;
}) {
  const { store } = options;
  const log = options.log ?? scopedLog('relocate');
  const trials = { ...libraryTrials, ...options.trials };
  const sync = options.sync ?? syncFolder;
  const step = options.step ?? (() => Promise.resolve());

  const libraries = store.catalog.forWriting.listLibraries;
  const libraryOf = async (id: string) =>
    (await libraries()).find((row) => row.id === id);

  /** A disk that is not mounted leaves an empty folder behind. What has begun
   * here left its own folder, and its files have one of their names. */
  async function isHere(relocation: Relocation, files: LibraryFiles) {
    const isThere = (path: string) => files.look(path).catch(unlessEnded);
    if (!(await isThere(files.root))?.isDirectory) return false;
    if (relocation.state === 'waiting' || await hasMovingFolder(files)) {
      return true;
    }
    for (const file of relocation.files) {
      for (const path of [file.old, file.new]) {
        if (await isThere(join(files.root, path))) return true;
      }
    }
    return false;
  }

  /** Files which are not on the wanted side yet. */
  const pendingFiles = ({ files, target }: Relocation) =>
    files.filter(({ side }) => side !== target);

  async function checkSource(files: LibraryFiles, file: MovedFile) {
    const path = join(files.root, file[file.side]);
    const info = await files.look(path);
    if (!info) {
      // Lyrics or a picture may have been deleted. Then nothing moves.
      if (file.kind !== 'song') return null;
      throw new Blocked('file_missing', file[file.side]);
    }
    if (!info.isFile || !await files.inside(path)) {
      throw new Blocked('file_changed', file[file.side]);
    }
    if (!mayRemove(await files.facts(dirname(path)), info)) {
      throw new Blocked('library_read_only', file[file.side]);
    }
    return info;
  }

  /** Unchanged by the same signs as for a scan. A save changes the file, and no
   * scan may have seen it since: then its sound tells that it is this song. */
  async function isKnownSong(
    file: LibraryFile,
    info: Deno.FileInfo,
    songId: string | null,
    known?: KnownFile,
  ): Promise<boolean> {
    if (known?.id !== songId) return false;
    if (
      known!.dev === info.dev && known!.ino === info.ino &&
      known!.size === info.size && known!.mtimeMs === info.mtime?.getTime()
    ) return true;
    if (known!.fingerprint === null) return false;
    const now = await file.files.during(() => options.media.fingerprint(file))
      .catch(unlessEnded);
    return now?.fingerprint === known!.fingerprint;
  }

  /** Nothing has this name, nor one that some systems take for the same. */
  async function checkFree(files: LibraryFiles, path: string) {
    const { root } = files;
    if (await files.look(join(root, path))) {
      throw new Blocked('file_exists', path);
    }
    for (const place of [...relativeFolders(root, [path]), path]) {
      const here = await files.look(join(root, place));
      if (here) {
        if (!here.isDirectory) throw new Blocked('file_exists', place);
        continue;
      }
      const twin = await twinOf(files, join(root, place), pathKey);
      if (twin) {
        throw new Blocked('file_exists', join(dirname(place), twin));
      }
      break;
    }
  }

  async function folderAccess(files: LibraryFiles, path: string) {
    return accessOf(await files.facts(join(files.root, path)));
  }

  /** Which folders the wanted side lacks, and which ones it leaves. A new one
   * is like the folder the songs come from, one that comes back like it was. */
  async function planFolders(
    files: LibraryFiles,
    relocation: Relocation,
    moving: readonly MovedFile[],
  ): Promise<MovedFolders> {
    const { root } = files;
    const { target, folders: known } = relocation;
    const from = moving.map((file) => file[file.side]);
    const model = await folderAccess(files, dirname(from[0]));
    const former = new Map(
      known[target].map(({ path, access }) => [path, access]),
    );
    const missing: MovedFolder[] = [];
    for (const path of relativeFolders(root, moving.map((f) => f[target]))) {
      if (await files.look(join(root, path))) continue;
      missing.push({ path, access: former.get(path) ?? model });
    }
    const left: MovedFolder[] = [];
    // An undo removes only what the move had made.
    const made = target === 'old'
      ? new Set(known.new.map(({ path }) => path))
      : null;
    for (const path of relativeFolders(root, from)) {
      if (made && !made.has(path)) continue;
      left.push({ path, access: await folderAccess(files, path) });
    }
    return target === 'new'
      ? { new: missing, old: left }
      : { old: missing, new: left };
  }

  /** The first folder whose owner, group or permissions can't be given. */
  async function refusedAccess(
    files: LibraryFiles,
    folders: readonly MovedFolder[],
  ): Promise<RelocationProblem | null> {
    const tried = new Set<string>();
    for (const { path, access } of folders) {
      const key = JSON.stringify(access);
      if (tried.has(key)) continue;
      tried.add(key);
      const code = await trials.accessProblem(files, access);
      if (code) return trialProblem(code, path);
    }
    return null;
  }

  /** Everything that can be known is found out before the first file moves, by
   * trying it where nobody sees it. */
  async function check(
    relocation: Relocation,
    files: LibraryFiles,
  ): Promise<Checked> {
    const { root } = files;
    const { libraryId, target, otherAccess } = relocation;
    const problem = (code: RelocationProblemCode, path: string | null) => ({
      problem: { code, path },
    });
    try {
      if (!(await files.look(root))?.isDirectory) {
        return problem('library_unavailable', null);
      }
      if (!await trials.writable(files, root)) {
        return problem('library_read_only', null);
      }
      const moving: MovedFile[] = [];
      const known = await store.catalog.songsAt(
        libraryId,
        relocation.files.flatMap((file) => [file.old, file.new]),
      );
      const places = new Set<string>();
      for (const file of pendingFiles(relocation)) {
        const info = await checkSource(files, file);
        if (!info) continue;
        const place = file[file.side];
        if (
          file.kind === 'song' && !await isKnownSong(
            { files, path: join(root, place) },
            info,
            file.songId,
            known.get(place),
          )
        ) return problem('file_changed', place);
        const wanted = file[target];
        if (known.has(wanted) || places.has(pathKey(wanted))) {
          return problem('file_exists', wanted);
        }
        places.add(pathKey(wanted));
        await checkFree(files, wanted);
        moving.push(file);
      }
      if (!moving.length) return 'nothing to move';
      const existing = async (path: string) => {
        let at = dirname(path);
        while (!await files.look(join(root, at))) at = dirname(at);
        return at;
      };
      const used = new Set<string>();
      for (const file of moving) {
        used.add(dirname(file[file.side]));
        used.add(await existing(file[target]));
      }
      const device = (await files.facts(root)).dev;
      for (const folder of used) {
        const path = join(root, folder);
        if (!await trials.writable(files, path)) {
          return problem('library_read_only', folder);
        }
        if ((await files.facts(path)).dev !== device) {
          return problem('links_unsupported', folder);
        }
      }
      for (const file of moving) {
        const path = file[file.side];
        const code = await trials.linkProblem(files, join(root, path));
        if (code) return { problem: trialProblem(code, path) };
      }
      const folders = await planFolders(files, relocation, moving);
      if (!otherAccess) {
        const refused = await refusedAccess(files, folders[target]);
        if (refused) return { problem: refused };
      }
      return { folders };
    } catch (error) {
      if (error instanceof Blocked) return problem(error.code, error.path);
      if (isRefusal(error)) return problem('library_read_only', null);
      throw error;
    }
  }

  const label = (id: string, position: number) => `${id}~${position}`;

  /** The name on the wanted side, for the file system and then for the catalog.
   * False when the file is gone: another program has it now, or nobody. With
   * `known` a song has to be the one that the catalog knows at its place. */
  async function giveName(
    relocation: Relocation,
    position: number,
    files: LibraryFiles,
    safe: Set<string>,
    known: ReadonlyMap<string, KnownFile> | null,
  ): Promise<boolean> {
    const { root } = files;
    const { id, target, folders } = relocation;
    const file = relocation.files[position];
    const from = join(root, file[file.side]);
    const to = join(root, file[target]);
    for (;;) {
      if (!await files.look(from)) return false;
      // Together, so that nobody takes the empty folder away in between.
      const added = await options.folders(root, async () => {
        const made = await makeFolders(files, folders[target]);
        if (made.length) await step('folders made');
        for (const folder of made) safe.delete(folder);
        return await addName(files, from, to);
      }, files.signal);
      if (added === 'taken') throw new Blocked('file_exists', file[target]);
      if (added === 'changed') {
        const now = await files.look(from);
        if (now && !now.isFile) {
          throw new Blocked('file_changed', file[file.side]);
        }
        continue;
      }
      if (known && file.kind === 'song') {
        // Another program can have put another song there since the check. The
        // new name stays with this one, so it is the one to look at.
        const info = await files.look(to);
        if (!info) continue;
        const place = file[file.side];
        const named = { files, path: to };
        if (!await isKnownSong(named, info, file.songId, known.get(place))) {
          await removeName(files, to, from, label(id, position));
          throw new Blocked('file_changed', place);
        }
      }
      // The way to the new name comes first. An earlier attempt can have made
      // these folders, and nobody knows whether they are on disk.
      for (const folder of [root, ...foldersOf(root, to)]) {
        if (safe.has(folder)) continue;
        await sync(files, folder);
        safe.add(folder);
      }
      await sync(files, dirname(to));
      await step('named');
      if (!await store.relocations.fileMoved(relocation, position, root)) {
        throw new Replaced();
      }
      await step('recorded');
      return true;
    }
  }

  async function takeName(
    { id, files: moved, target }: Relocation,
    position: number,
    files: LibraryFiles,
  ) {
    const path = join(files.root, moved[position][otherSide(target)]);
    const keep = join(files.root, moved[position][target]);
    const steps = { aside: () => step('aside') };
    const back = await removeName(
      files,
      path,
      keep,
      label(id, position),
      steps,
    );
    if (back) log.event('file_put_back', { path: back });
    await step('removed');
  }

  /** After a stop a file can have two names. The recorded one stays, and this
   * attempt starts like the first. */
  async function tidyNames(relocation: Relocation, files: LibraryFiles) {
    const places = twoNames(relocation, files.root);
    const back = await clearLeftAside(files, places);
    for (const [label, { path, keep }] of places) {
      const placed = await removeName(files, path, keep, label);
      if (placed) back.push(placed);
    }
    for (const path of back) log.event('file_put_back', { path });
  }

  /** The recorded name of each file, and the one which it must not have. */
  function twoNames({ id, files }: Relocation, root: string) {
    return new Map(files.map((file, position) => [label(id, position), {
      path: join(root, file[otherSide(file.side)]),
      keep: join(root, file[file.side]),
    }]));
  }

  /** After a power failure a name can be aside again although its move was
   * done. Nobody else would ever look there. */
  const clearIn = async (library: LibraryRow) =>
    await withFiles(lifeOf(library), async (files) => {
      const { root } = files;
      const labels = await labelsAside(files);
      if (!labels.length || !await trials.writable(files, root)) return;
      const back: string[] = [];
      for (const id of new Set(labels.map((name) => name.split('~')[0]))) {
        const relocation = await store.relocations.get(id);
        if (
          relocation?.state !== 'done' || relocation.libraryId !== library.id
        ) continue;
        back.push(...await clearLeftAside(files, twoNames(relocation, root)));
      }
      await sync(files, await movingFolder(files));
      for (const path of back) {
        await sync(files, dirname(path));
        log.event('file_put_back', { path });
      }
    });

  async function clearFinished() {
    for (const library of await libraries()) {
      await clearIn(library).catch((error) => {
        // The next scan looks into the folder that it has now.
        if (error instanceof LibraryGoneError) return;
        if (isStop(error)) throw error;
        log.event('relocation_failed', { library: library.id, error });
      });
    }
  }

  /** Names went, others came. All of that is on disk before anybody calls the
   * move done, since nobody looks at a finished one again. */
  async function syncPlaces(relocation: Relocation, files: LibraryFiles) {
    const { root } = files;
    const names = relocation.files.flatMap((file) => [file.old, file.new]);
    const places = [
      root,
      ...relativeFolders(root, names).map((folder) => join(root, folder)),
      await movingFolder(files),
    ];
    for (const folder of places) {
      if (await files.look(folder)) await sync(files, folder);
    }
  }

  /** Brings all files to the target. Repeating it does no harm. */
  async function bringFiles(
    relocation: Relocation,
    files: LibraryFiles,
    signal?: AbortSignal,
  ) {
    const { libraryId, target, wanted, folders } = relocation;
    const safe = new Set<string>();
    await tidyNames(relocation, files);
    // On the way back all files go along, so that the album is in one place.
    const known = target === wanted
      ? await store.catalog.songsAt(
        libraryId,
        pendingFiles(relocation).map((file) => file[file.side]),
      )
      : null;
    for (const [position, file] of relocation.files.entries()) {
      signal?.throwIfAborted();
      if (file.side === target) continue;
      if (!await store.relocations.isUnderWay(relocation)) throw new Replaced();
      if (await giveName(relocation, position, files, safe, known)) {
        await takeName(relocation, position, files);
      }
    }
    await options.folders(
      files.root,
      () => removeEmptyFolders(files, folders[otherSide(target)]),
      files.signal,
    );
    await step('folders removed');
    await syncPlaces(relocation, files);
  }

  function problemOf(error: unknown): RelocationProblem {
    if (error instanceof Blocked) return { code: error.code, path: error.path };
    return {
      code: isRefusal(error) ? 'library_read_only' : 'failed',
      path: null,
    };
  }

  async function end(
    relocation: Relocation,
    side: Side,
    problem: RelocationProblem | null,
  ): Promise<Relocation | 'cancelled'> {
    return await store.relocations.finish(relocation, side, problem)
      ? await store.relocations.get(relocation.id) ?? 'cancelled'
      : 'cancelled';
  }

  /** Ends with all files on one side: the wanted one, or where they were. When
   * both ways are blocked it stays unfinished, and every file has one name.
   * Until it begins, somebody can take it back at any time. */
  async function run(
    asked: Relocation,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    signal?.throwIfAborted();
    try {
      const library = await libraryOf(asked.libraryId);
      if (library) {
        return await withFiles(
          lifeOf(library),
          // An earlier life may have gone on with it until now.
          async (files) => {
            const now = await store.relocations.get(asked.id);
            if (now?.request !== asked.request || now.state === 'done') {
              throw new Replaced();
            }
            return await runWith(files, now, signal);
          },
        );
      }
    } catch (error) {
      if (error instanceof Replaced) return 'cancelled';
      if (!(error instanceof LibraryGoneError)) throw error;
      // It goes on in the other folder, as after a kill.
      if (await libraryOf(asked.libraryId)) return 'interrupted';
    }
    // Somebody removed the library. Its files are nobody's business any more.
    const problem = { code: 'library_unavailable', path: null } as const;
    return await end(asked, otherSide(asked.wanted), problem);
  }

  async function runWith(
    files: LibraryFiles,
    asked: Relocation,
    signal?: AbortSignal,
  ): Promise<Relocation | 'cancelled'> {
    const { id } = asked;
    let relocation: Relocation | null = asked;
    const available = await isHere(relocation, files);
    if (
      relocation.state === 'waiting' && relocation.wanted === 'new' && available
    ) {
      const also = await options.current?.(relocation, files) ?? [];
      if (also === 'changed') {
        const problem = { code: 'suggestion_changed', path: null } as const;
        return await end(asked, 'old', problem);
      }
      if (also.length) {
        relocation = await store.relocations.addFiles(asked, also);
      }
      if (!relocation) return 'cancelled';
    }
    if (relocation.state === 'waiting') {
      const checked = available
        ? await check(relocation, files)
        : { problem: { code: 'library_unavailable', path: null } as const };
      // A shutdown closes the media, too, and no song is known without it.
      signal?.throwIfAborted();
      if (checked === 'nothing to move') {
        return await end(asked, relocation.target, null);
      }
      if ('problem' in checked) {
        return await end(
          asked,
          otherSide(relocation.target),
          checked.problem,
        );
      }
      relocation = await store.relocations.begin(asked, checked.folders);
      if (!relocation) return 'cancelled';
      await step('begun');
    }
    // It has begun, and goes on once its disk is back or can be changed again.
    const code = !available
      ? 'library_unavailable'
      : await trials.writable(files, files.root)
      ? null
      : 'library_read_only';
    if (code) {
      await store.relocations.stopped(asked, { code, path: null });
      return (await store.relocations.get(id))!;
    }
    await clearTrials(files);
    for (let attempt = 0;; attempt++) {
      try {
        await bringFiles(relocation, files, signal);
        const { target, wanted, problem } = relocation;
        const why = target === wanted ? null : problem;
        if (!await store.relocations.finish(asked, target, why)) {
          throw new Replaced();
        }
        break;
      } catch (error) {
        unlessEnded(error);
        if (error instanceof Replaced) throw error;
        // The library has left, and its life ends any moment.
        if (error instanceof LibrarySourcesChanged) {
          throw new LibraryGoneError();
        }
        // The next start goes on from here.
        if (signal?.aborted) {
          throw error instanceof Blocked ? signal.reason : error;
        }
        if (!(error instanceof Blocked)) {
          log.event('relocation_failed', { relocation: id, error });
        }
        const problem = problemOf(error);
        if (attempt) {
          await store.relocations.stopped(asked, problem);
          break;
        }
        relocation = await store.relocations.turnBack(asked, problem);
        if (!relocation) throw new Replaced();
        await step('turned back');
      }
    }
    return (await store.relocations.get(id))!;
  }

  /** Lyrics and covers which came to the album after it had moved. */
  async function newCompanions(
    { files: moved, folders }: Relocation,
    files: LibraryFiles,
  ): Promise<Omit<MovedFile, 'side'>[]> {
    const { root } = files;
    const known = new Set(moved.map((file) => file.new));
    const found: Omit<MovedFile, 'side'>[] = [];
    const songs = moved.filter(({ kind }) => kind === 'song');
    for (const song of songs) {
      const stem = song.new.slice(0, -extname(song.new).length);
      const former = song.old.slice(0, -extname(song.old).length);
      const at = join(root, song.new);
      if (!await files.look(at)) continue;
      for (const path of sidecarsAmong(await files.list(dirname(at)), at)) {
        const place = relative(root, path);
        if (known.has(place)) continue;
        found.push({
          kind: 'lyrics',
          songId: song.songId,
          old: former + place.slice(stem.length),
          new: place,
        });
      }
    }
    // Only a folder which the move had made belongs to this album for certain.
    const made = new Set(folders.new.map(({ path }) => path));
    // The artist's picture lies above the album.
    const pictures =
      moved.find(({ kind, old }) =>
        kind === 'picture' && !isArtistFile(basename(old))
      ) ?? songs[0];
    for (const folder of new Set(songs.map((song) => dirname(song.new)))) {
      if (!made.has(folder) || !await files.look(join(root, folder))) continue;
      for (const entry of await files.list(join(root, folder))) {
        const place = join(folder, entry.name);
        if (!entry.isFile || !isCoverFile(entry.name) || known.has(place)) {
          continue;
        }
        found.push({
          kind: 'picture',
          songId: null,
          old: join(dirname(pictures.old), entry.name),
          new: place,
        });
      }
    }
    return found;
  }

  /** Those of these folders which are there. */
  async function thoseLeft(files: LibraryFiles, folders: Iterable<string>) {
    const left: string[] = [];
    for (const folder of folders) {
      if (await files.look(join(files.root, folder)).catch(unlessEnded)) {
        left.push(folder === '.' ? '' : folder);
      }
    }
    return left;
  }

  async function announce(
    relocations: readonly Relocation[],
    signal?: AbortSignal,
  ) {
    const byLibrary = Map.groupBy(relocations, (row) => row.libraryId);
    for (const [libraryId, rows] of byLibrary) {
      const library = await libraryOf(libraryId);
      if (!library) continue;
      try {
        const places = rows.flatMap(({ files }) => files)
          .flatMap((file) => [dirname(file.old), dirname(file.new)]);
        const folders = await withFiles(
          lifeOf(library),
          (files) => thoseLeft(files, new Set(places)),
        );
        // It waits for a scan, so nothing is lent any more.
        if (folders.length) await options.moved?.(libraryId, folders);
      } catch (error) {
        // All of its other folder is scanned.
        if (error instanceof LibraryGoneError) continue;
        // Who scans closes as well, and the next start scans anyway.
        if (isClosing(error)) {
          signal?.throwIfAborted();
          throw error;
        }
        // The other libraries are scanned all the same.
        log.event('relocation_failed', { library: libraryId, error });
      }
    }
  }

  /** One that fails must not stop the others, nor the scan. */
  async function finish(
    relocation: Relocation,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const { id } = relocation;
    try {
      return await run(relocation, signal);
    } catch (error) {
      if (isStop(error, signal)) throw error;
      log.event('relocation_failed', { relocation: id, error });
      signal?.throwIfAborted();
      return await endFailed(relocation, problemOf(error)).catch((error) => {
        // Not even that can be stored. Whoever asked has to come back later.
        log.event('relocation_failed', { relocation: id, error });
        signal?.throwIfAborted();
        return 'unknown';
      });
    }
  }

  /** Before a move has begun, every file has its old name, so it can end. After
   * that nobody knows how far it came, and it stays open. */
  async function endFailed(
    relocation: Relocation,
    problem: RelocationProblem,
  ): Promise<Relocation | 'cancelled'> {
    const { id, request, target } = relocation;
    const now = await store.relocations.get(id);
    if (now?.request !== request) return 'cancelled';
    if (now.state === 'waiting') {
      return await end(relocation, otherSide(target), problem);
    }
    if (now.state === 'moving') {
      await store.relocations.stopped(relocation, problem);
    }
    return await store.relocations.get(id) ?? 'cancelled';
  }

  /** An interrupted move comes before any other: its files may have two names.
   * Returns those for which that is still so. */
  async function finishInterrupted(signal?: AbortSignal) {
    const unclear: Relocation[] = [];
    const ended: Relocation[] = [];
    for (const id of await store.relocations.unfinished()) {
      signal?.throwIfAborted();
      const before = await store.relocations.get(id);
      if (before?.state !== 'moving') continue;
      const relocation = await finish(before, signal);
      if (relocation === 'cancelled') continue;
      if (relocation === 'unknown' || relocation === 'interrupted') {
        unclear.push(before);
      } else if (isUnclear(relocation)) unclear.push(relocation);
      else if (relocation.state === 'done') ended.push(relocation);
    }
    if (ended.length) {
      options.finished?.(ended.map(({ id }) => id));
      await announce(ended, signal);
    }
    return unclear;
  }

  return {
    /** Remembers a move which somebody has decided. */
    add: (relocation: NewRelocation) => store.relocations.add(relocation),
    /** Remembers that all files should go back. */
    async addUndo(id: string, otherAccess = false): Promise<void> {
      const relocation = await store.relocations.get(id);
      if (!relocation) throw new Error('Unknown relocation');
      const library = await libraryOf(relocation.libraryId);
      await store.relocations.addReturn(
        id,
        'old',
        otherAccess,
        library
          ? await withFiles(
            lifeOf(library),
            (files) => newCompanions(relocation, files),
          )
          : [],
      );
    },
    /** Moves the album that has waited longest, after whatever was interrupted,
     * and returns it when it is done, so that one less is left. Null when no
     * other can go now: there is none, an interrupted move of its library can't
     * be finished yet, or the database fails. The caller has both turns. */
    async next(signal?: AbortSignal): Promise<Relocation | null> {
      const unclear = await finishInterrupted(signal);
      for (const id of await store.relocations.unfinished()) {
        const waiting = await store.relocations.get(id);
        if (
          waiting?.state !== 'waiting' ||
          unclear.some((other) => other.libraryId === waiting.libraryId)
        ) continue;
        const relocation = await finish(waiting, signal);
        if (relocation === 'cancelled') continue;
        if (relocation === 'unknown') return null;
        if (relocation === 'interrupted') {
          unclear.push(waiting);
          continue;
        }
        if (relocation.state === 'done') return relocation;
        // It has begun and stays open. Others can go unless its files are
        // between two names.
        if (isUnclear(relocation)) unclear.push(relocation);
      }
      return null;
    },
    /** Saves in a library where no file is between two names, once what was
     * interrupted has come to an end. A save would replace one of the names and
     * leave the other behind. What is for a whole album also waits while that
     * lies in two folders. The caller has the turn of the scans. */
    saveAfterInterrupted(
      { libraryId, albumId, work, refused }: LibrarySave,
    ): Promise<void> {
      return options.writes.run(async () => {
        const unclear = await finishInterrupted();
        const library = typeof libraryId === 'function'
          ? await libraryId()
          : libraryId;
        const mustWait = unclear.some((row) => row.libraryId === library) ||
          albumId !== null &&
            await store.relocations.isMoving({ albumId });
        await (mustWait ? refused() : work());
      });
    },
    /** Lets the folders of these moves be scanned, each library once. */
    announce,
    /** Before a scan reads anything, and within its turn: what was interrupted
     * comes to an end. Returns the places which it must leave alone, because a
     * file there may still have two names. */
    settle(signal?: AbortSignal): Promise<{ library: string; path: string }[]> {
      return options.writes.run(async () => {
        const left = await finishInterrupted(signal);
        await clearFinished();
        return left.flatMap(({ libraryId, files }) =>
          files.flatMap((file) =>
            [file.old, file.new].map((path) => ({ library: libraryId, path }))
          )
        );
      }, signal);
    },
  };
}
export type Relocations = ReturnType<typeof createRelocations>;
