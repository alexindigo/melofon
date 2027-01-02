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
  look,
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
import { inLibrary, PathOutsideLibraryError } from './libraries.ts';
import { type Log, scopedLog } from './logging.ts';
import { lyricsSidecars } from './lyrics.ts';
import type { Media } from './media.ts';
import { pathKey } from './naming.ts';
import { isClosing, isStop } from './operations.ts';
import type { KnownFile } from './store/catalog.ts';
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

/** How an attempt came out. `cancelled`: somebody took it back before it began.
 * `unknown`: not even that it failed can be said. */
type Outcome = Relocation | 'cancelled' | 'unknown';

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
  media: Pick<Media, 'fingerprint'>;
  /** Everything that changes files of the library, one at a time. */
  writes: Turn;
  /** Making and removing folders, shared with uploads, by library folder. */
  folders: <T>(root: string, work: () => Promise<T>) => Promise<T>;
  /** Files arrived in or left these folders of a library. */
  moved?: (libraryId: string, folders: string[]) => Promise<void>;
  /** These interrupted moves have come to an end. */
  finished?: (ids: string[]) => void;
  /** Looks again at what somebody said yes to. `changed` when it would be
   * another suggestion now; otherwise what has to go along by now. */
  current?: (
    relocation: Relocation,
  ) => Promise<'changed' | Omit<MovedFile, 'side'>[]>;
  log?: Log;
  step?: (step: RelocationStep) => Promise<void>;
  /** Keeps a folder's entries through a power failure. */
  sync?: (folder: string) => Promise<void>;
  /** What the file system and this process can do, found out by trying. */
  trials?: Partial<typeof libraryTrials>;
}) {
  const { store } = options;
  const log = options.log ?? scopedLog('relocate');
  const trials = { ...libraryTrials, ...options.trials };
  const sync = options.sync ?? syncFolder;
  const step = options.step ?? (() => Promise.resolve());

  const libraries = store.catalog.forWriting.listLibraries;
  async function libraryRoot(id: string): Promise<string | null> {
    return (await libraries()).find((row) => row.id === id)?.path ?? null;
  }

  /** A disk that is not mounted leaves an empty folder behind. What has begun
   * here left its own folder, and its files have one of their names. */
  async function isHere({ state, files }: Relocation, root: string) {
    if (!(await look(root).catch(() => null))?.isDirectory) return false;
    if (state === 'waiting' || await hasMovingFolder(root)) return true;
    for (const file of files) {
      for (const path of [file.old, file.new]) {
        if (await look(join(root, path)).catch(() => null)) return true;
      }
    }
    return false;
  }

  /** Files which are not on the wanted side yet. */
  const pendingFiles = ({ files, target }: Relocation) =>
    files.filter(({ side }) => side !== target);

  async function checkSource(root: string, file: MovedFile) {
    const path = join(root, file[file.side]);
    const info = await look(path);
    if (!info) {
      // Lyrics or a picture may have been deleted. Then nothing moves.
      if (file.kind !== 'song') return null;
      throw new Blocked('file_missing', file[file.side]);
    }
    if (!info.isFile) throw new Blocked('file_changed', file[file.side]);
    try {
      await inLibrary(path, root);
    } catch (error) {
      if (!(error instanceof PathOutsideLibraryError)) throw error;
      throw new Blocked('file_changed', file[file.side]);
    }
    if (!mayRemove(await Deno.lstat(dirname(path)), info)) {
      throw new Blocked('library_read_only', file[file.side]);
    }
    return info;
  }

  /** Unchanged by the same signs as for a scan. A save changes the file, and no
   * scan may have seen it since: then its sound tells that it is this song. */
  async function isKnownSong(
    path: string,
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
    const now = await options.media.fingerprint(path).catch(() => null);
    return now?.fingerprint === known!.fingerprint;
  }

  /** Nothing has this name, nor one that some systems take for the same. */
  async function checkFree(root: string, path: string) {
    if (await look(join(root, path))) throw new Blocked('file_exists', path);
    for (const place of [...relativeFolders(root, [path]), path]) {
      const here = await look(join(root, place));
      if (here) {
        if (!here.isDirectory) throw new Blocked('file_exists', place);
        continue;
      }
      const twin = await twinOf(join(root, place), pathKey);
      if (twin) {
        throw new Blocked('file_exists', join(dirname(place), twin));
      }
      break;
    }
  }

  async function folderAccess(root: string, path: string) {
    return accessOf(await Deno.lstat(join(root, path)));
  }

  /** Which folders the wanted side lacks, and which ones it leaves. A new one
   * is like the folder the songs come from, one that comes back like it was. */
  async function planFolders(
    root: string,
    relocation: Relocation,
    files: readonly MovedFile[],
  ): Promise<MovedFolders> {
    const { target, folders: known } = relocation;
    const from = files.map((file) => file[file.side]);
    const model = await folderAccess(root, dirname(from[0]));
    const former = new Map(
      known[target].map(({ path, access }) => [path, access]),
    );
    const missing: MovedFolder[] = [];
    for (const path of relativeFolders(root, files.map((f) => f[target]))) {
      if (await look(join(root, path))) continue;
      missing.push({ path, access: former.get(path) ?? model });
    }
    const left: MovedFolder[] = [];
    // An undo removes only what the move had made.
    const made = target === 'old'
      ? new Set(known.new.map(({ path }) => path))
      : null;
    for (const path of relativeFolders(root, from)) {
      if (made && !made.has(path)) continue;
      left.push({ path, access: await folderAccess(root, path) });
    }
    return target === 'new'
      ? { new: missing, old: left }
      : { old: missing, new: left };
  }

  /** The first folder whose owner, group or permissions can't be given. */
  async function refusedAccess(
    root: string,
    folders: readonly MovedFolder[],
  ): Promise<RelocationProblem | null> {
    const tried = new Set<string>();
    for (const { path, access } of folders) {
      const key = JSON.stringify(access);
      if (tried.has(key)) continue;
      tried.add(key);
      const code = await trials.accessProblem(root, access);
      if (code) return trialProblem(code, path);
    }
    return null;
  }

  /** Everything that can be known is found out before the first file moves, by
   * trying it where nobody sees it. */
  async function check(relocation: Relocation, root: string): Promise<Checked> {
    const { libraryId, target, otherAccess } = relocation;
    const problem = (code: RelocationProblemCode, path: string | null) => ({
      problem: { code, path },
    });
    try {
      if (!(await look(root))?.isDirectory) {
        return problem('library_unavailable', null);
      }
      if (!await trials.writable(root)) {
        return problem('library_read_only', null);
      }
      const files: MovedFile[] = [];
      const known = await store.catalog.songsAt(
        libraryId,
        relocation.files.flatMap((file) => [file.old, file.new]),
      );
      const places = new Set<string>();
      for (const file of pendingFiles(relocation)) {
        const info = await checkSource(root, file);
        if (!info) continue;
        const place = file[file.side];
        if (
          file.kind === 'song' && !await isKnownSong(
            join(root, place),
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
        await checkFree(root, wanted);
        files.push(file);
      }
      if (!files.length) return 'nothing to move';
      const existing = async (path: string) => {
        let at = dirname(path);
        while (!await look(join(root, at))) at = dirname(at);
        return at;
      };
      const used = new Set<string>();
      for (const file of files) {
        used.add(dirname(file[file.side]));
        used.add(await existing(file[target]));
      }
      const device = (await Deno.lstat(root)).dev;
      for (const folder of used) {
        const path = join(root, folder);
        if (!await trials.writable(path)) {
          return problem('library_read_only', folder);
        }
        if ((await Deno.lstat(path)).dev !== device) {
          return problem('links_unsupported', folder);
        }
      }
      for (const file of files) {
        const path = file[file.side];
        const code = await trials.linkProblem(root, join(root, path));
        if (code) return { problem: trialProblem(code, path) };
      }
      const folders = await planFolders(root, relocation, files);
      if (!otherAccess) {
        const refused = await refusedAccess(root, folders[target]);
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
    root: string,
    safe: Set<string>,
    known: ReadonlyMap<string, KnownFile> | null,
  ): Promise<boolean> {
    const { id, target, folders } = relocation;
    const file = relocation.files[position];
    const from = join(root, file[file.side]);
    const to = join(root, file[target]);
    for (;;) {
      if (!await look(from)) return false;
      // Together, so that nobody takes the empty folder away in between.
      const added = await options.folders(root, async () => {
        const made = await makeFolders(root, folders[target]);
        if (made.length) await step('folders made');
        for (const folder of made) safe.delete(folder);
        return await addName(from, to);
      });
      if (added === 'taken') throw new Blocked('file_exists', file[target]);
      if (added === 'changed') {
        const now = await look(from);
        if (now && !now.isFile) {
          throw new Blocked('file_changed', file[file.side]);
        }
        continue;
      }
      if (known && file.kind === 'song') {
        // Another program can have put another song there since the check. The
        // new name stays with this one, so it is the one to look at.
        const info = await look(to);
        if (!info) continue;
        const place = file[file.side];
        if (!await isKnownSong(to, info, file.songId, known.get(place))) {
          await removeName(root, to, from, label(id, position));
          throw new Blocked('file_changed', place);
        }
      }
      // The way to the new name comes first. An earlier attempt can have made
      // these folders, and nobody knows whether they are on disk.
      for (const folder of [root, ...foldersOf(root, to)]) {
        if (safe.has(folder)) continue;
        await sync(folder);
        safe.add(folder);
      }
      await sync(dirname(to));
      await step('named');
      await store.relocations.fileMoved(id, position, root);
      await step('recorded');
      return true;
    }
  }

  async function takeName(
    { id, files, target }: Relocation,
    position: number,
    root: string,
  ) {
    const path = join(root, files[position][otherSide(target)]);
    const keep = join(root, files[position][target]);
    const steps = { aside: () => step('aside') };
    const back = await removeName(root, path, keep, label(id, position), steps);
    if (back) log.event('file_put_back', { path: back });
    await step('removed');
  }

  /** After a stop a file can have two names. The recorded one stays, and this
   * attempt starts like the first. */
  async function tidyNames(relocation: Relocation, root: string) {
    const places = twoNames(relocation, root);
    const back = await clearLeftAside(root, places);
    for (const [label, { path, keep }] of places) {
      const placed = await removeName(root, path, keep, label);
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
  async function clearFinished() {
    for (const { id: libraryId, path: root } of await libraries()) {
      try {
        const labels = await labelsAside(root);
        if (!labels.length || !await trials.writable(root)) continue;
        const back: string[] = [];
        for (const id of new Set(labels.map((name) => name.split('~')[0]))) {
          const relocation = await store.relocations.get(id);
          if (
            relocation?.state !== 'done' || relocation.libraryId !== libraryId
          ) continue;
          back.push(...await clearLeftAside(root, twoNames(relocation, root)));
        }
        await sync(await movingFolder(root));
        for (const path of back) {
          await sync(dirname(path));
          log.event('file_put_back', { path });
        }
      } catch (error) {
        log.event('relocation_failed', { library: libraryId, error });
      }
    }
  }

  /** Names went, others came. All of that is on disk before anybody calls the
   * move done, since nobody looks at a finished one again. */
  async function syncPlaces({ files }: Relocation, root: string) {
    const places = [
      root,
      ...relativeFolders(root, files.flatMap((file) => [file.old, file.new]))
        .map((folder) => join(root, folder)),
      await movingFolder(root),
    ];
    for (const folder of places) if (await look(folder)) await sync(folder);
  }

  /** Brings all files to the target. Repeating it does no harm. */
  async function bringFiles(
    relocation: Relocation,
    root: string,
    signal?: AbortSignal,
  ) {
    const { libraryId, target, wanted, files, folders } = relocation;
    const safe = new Set<string>();
    await tidyNames(relocation, root);
    // On the way back all files go along, so that the album is in one place.
    const known = target === wanted
      ? await store.catalog.songsAt(
        libraryId,
        pendingFiles(relocation).map((file) => file[file.side]),
      )
      : null;
    for (const [position, file] of files.entries()) {
      signal?.throwIfAborted();
      if (file.side === target) continue;
      if (await giveName(relocation, position, root, safe, known)) {
        await takeName(relocation, position, root);
      }
    }
    await options.folders(
      root,
      () => removeEmptyFolders(root, folders[otherSide(target)]),
    );
    await step('folders removed');
    await syncPlaces(relocation, root);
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
  ): Promise<Relocation | 'cancelled'> {
    const { id } = asked;
    let relocation: Relocation | null = asked;
    signal?.throwIfAborted();
    const root = await libraryRoot(relocation.libraryId);
    if (root === null) {
      // Somebody removed the library. Its files are nobody's business any more.
      const problem = { code: 'library_unavailable', path: null } as const;
      return await end(asked, otherSide(relocation.wanted), problem);
    }
    const available = await isHere(relocation, root);
    if (
      relocation.state === 'waiting' && relocation.wanted === 'new' && available
    ) {
      const also = await options.current?.(relocation) ?? [];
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
        ? await check(relocation, root)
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
      : await trials.writable(root)
      ? null
      : 'library_read_only';
    if (code) {
      await store.relocations.stopped(id, { code, path: null });
      return (await store.relocations.get(id))!;
    }
    await clearTrials(root);
    for (let attempt = 0;; attempt++) {
      try {
        await bringFiles(relocation, root, signal);
        await store.relocations.finish(
          asked,
          relocation.target,
          relocation.target === relocation.wanted ? null : relocation.problem,
        );
        break;
      } catch (error) {
        // The next start goes on from here.
        if (signal?.aborted) {
          throw error instanceof Blocked ? signal.reason : error;
        }
        if (!(error instanceof Blocked)) {
          log.event('relocation_failed', { relocation: id, error });
        }
        const problem = problemOf(error);
        if (attempt) {
          await store.relocations.stopped(id, problem);
          break;
        }
        relocation = await store.relocations.turnBack(id, problem);
        await step('turned back');
      }
    }
    return (await store.relocations.get(id))!;
  }

  /** Lyrics and covers which came to the album after it had moved. */
  async function newCompanions(
    { files, folders }: Relocation,
    root: string,
  ): Promise<Omit<MovedFile, 'side'>[]> {
    const known = new Set(files.map((file) => file.new));
    const found: Omit<MovedFile, 'side'>[] = [];
    const songs = files.filter(({ kind }) => kind === 'song');
    for (const song of songs) {
      const stem = song.new.slice(0, -extname(song.new).length);
      const former = song.old.slice(0, -extname(song.old).length);
      if (!await look(join(root, song.new))) continue;
      for (const path of await lyricsSidecars(join(root, song.new))) {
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
      files.find(({ kind, old }) =>
        kind === 'picture' && !isArtistFile(basename(old))
      ) ?? songs[0];
    for (const folder of new Set(songs.map((song) => dirname(song.new)))) {
      if (!made.has(folder) || !await look(join(root, folder))) continue;
      for await (const entry of Deno.readDir(join(root, folder))) {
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

  async function announce(
    relocations: readonly Relocation[],
    signal?: AbortSignal,
  ) {
    const byLibrary = Map.groupBy(relocations, (row) => row.libraryId);
    for (const [libraryId, rows] of byLibrary) {
      const root = await libraryRoot(libraryId);
      if (root === null) continue;
      const folders = new Set<string>();
      for (const { old, new: now } of rows.flatMap(({ files }) => files)) {
        for (const folder of [dirname(old), dirname(now)]) {
          if (await look(join(root, folder)).catch(() => null)) {
            folders.add(folder === '.' ? '' : folder);
          }
        }
      }
      if (!folders.size) continue;
      try {
        await options.moved?.(libraryId, [...folders]);
      } catch (error) {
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
    if (now.state === 'moving') await store.relocations.stopped(id, problem);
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
      if (relocation === 'unknown') unclear.push(before);
      else if (isUnclear(relocation)) unclear.push(relocation);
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
      const root = relocation && await libraryRoot(relocation.libraryId);
      if (!relocation) throw new Error('Unknown relocation');
      await store.relocations.addReturn(
        id,
        'old',
        otherAccess,
        root ? await newCompanions(relocation, root) : [],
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
