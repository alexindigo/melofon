// Gives a file another name within its library. No step replaces a file, and a
// name is taken away only when the same file has another one. All paths here are
// absolute and inside the library whose files are given.
import { constants } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { type LibraryFiles, unlessEnded } from './library-files.ts';
import type {
  FolderAccess,
  MovedFolder,
  RelocationProblemCode,
} from './store/relocations.ts';

export const errorCode = (error: unknown): string =>
  (error as { code?: string } | null)?.code ?? '';

/** What a mount or its permissions answer to whoever may not change anything.
 * For a library that is a result, like any other. */
export const isRefusal = (error: unknown): boolean =>
  ['EROFS', 'EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP']
    .includes(errorCode(error));

export function sameFile(a: Deno.FileInfo, b: Deno.FileInfo): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Folders of `path` below `root`, the outermost first. */
export function foldersOf(root: string, path: string): string[] {
  const folders: string[] = [];
  for (let at = dirname(path); at !== root; at = dirname(at)) {
    if (!at.startsWith(`${root}/`)) {
      throw new Error('Path is not in its library');
    }
    folders.unshift(at);
  }
  return folders;
}

/** Names on their way out are put here, where no scan looks. */
const ownFolder = '.melofon/moving';

export async function movingFolder(files: LibraryFiles): Promise<string> {
  let path = files.root;
  for (const name of ownFolder.split('/')) {
    path = join(path, name);
    await files.mkdir(path).catch((error) => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
    if (!(await files.facts(path)).isDirectory) {
      throw new Error(`Not a folder: ${path}`);
    }
  }
  return path;
}

/** Something has moved in this library before. */
export async function hasMovingFolder(files: LibraryFiles): Promise<boolean> {
  return (await files.look(join(files.root, ownFolder)))?.isDirectory ?? false;
}

export const accessOf = (
  { uid, gid, mode }: Deno.FileInfo,
): FolderAccess => ({ uid: uid!, gid: gid!, mode: mode! & 0o7777 });

const sameAccess = (a: FolderAccess, b: FolderAccess) =>
  a.uid === b.uid && a.gid === b.gid && a.mode === b.mode;

/** As far as this process may. Returns whether all of it is as wanted. */
async function setAccess(
  files: LibraryFiles,
  path: string,
  wanted: FolderAccess,
): Promise<boolean> {
  const refused = (error: unknown) => {
    if (
      !['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL']
        .includes(errorCode(error))
    ) throw error;
  };
  const now = accessOf(await files.facts(path));
  if (now.uid !== wanted.uid) {
    await files.chown(path, wanted.uid, null).catch(refused);
  }
  if (now.gid !== wanted.gid) {
    await files.chown(path, null, wanted.gid).catch(refused);
  }
  // Another owner clears some of these bits, so they come last.
  await files.chmod(path, wanted.mode).catch(refused);
  return sameAccess(accessOf(await files.facts(path)), wanted);
}

async function trialPath(files: LibraryFiles): Promise<string> {
  return join(
    await movingFolder(files),
    `${files.life.key}.${crypto.randomUUID()}`,
  );
}

/** What a library can't do. */
export type TrialProblem = Extract<
  RelocationProblemCode,
  'library_read_only' | 'links_unsupported' | 'folder_access'
>;

/** Null when it works. Where not even the trial may be made, nothing can. */
async function tryOut(
  files: LibraryFiles,
  problem: TrialProblem,
  works: (trial: string) => Promise<boolean>,
): Promise<TrialProblem | null> {
  try {
    return await works(await trialPath(files)) ? null : problem;
  } catch (error) {
    if (isRefusal(error)) return 'library_read_only';
    throw error;
  }
}

/** Whether new folders can be like this one, tried with one that nobody sees. */
export function accessProblem(
  files: LibraryFiles,
  wanted: FolderAccess,
): Promise<TrialProblem | null> {
  return tryOut(files, 'folder_access', async (path) => {
    await files.mkdir(path);
    try {
      return await setAccess(files, path, wanted);
    } finally {
      await files.rmdir(path);
    }
  });
}

/** Makes what is missing. Paths are relative, the outermost folder first.
 * Returns every folder that has another entry or other permissions now. */
export async function makeFolders(
  files: LibraryFiles,
  folders: readonly MovedFolder[],
): Promise<string[]> {
  const changed = new Set<string>();
  for (const { path, access } of folders) {
    const folder = join(files.root, path);
    try {
      await files.mkdir(folder);
      changed.add(dirname(folder)).add(folder);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      if (!(await files.facts(folder)).isDirectory) throw error;
      // It was made just before a stop, or nobody uses it yet.
      if ((await files.list(folder)).length) continue;
      changed.add(folder);
    }
    await setAccess(files, folder, access);
  }
  return [...changed];
}

/** The innermost first, and only while they are empty. */
export async function removeEmptyFolders(
  files: LibraryFiles,
  folders: readonly MovedFolder[],
): Promise<void> {
  const deepest = [...folders].sort((a, b) =>
    b.path.split('/').length - a.path.split('/').length
  );
  for (const { path } of deepest) {
    await files.rmdir(join(files.root, path)).catch((error) => {
      if (
        !['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'].includes(errorCode(error))
      ) throw error;
    });
  }
}

export async function syncFolder(
  files: LibraryFiles,
  path: string,
): Promise<void> {
  try {
    await files.sync(path);
  } catch (error) {
    // Not every mounted file system can do this for folders.
    if (
      !(error instanceof Deno.errors.NotSupported) &&
      !['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EBADF', 'EACCES', 'EPERM']
        .includes(errorCode(error))
    ) throw error;
  }
}

/** The file gets a second name. `taken`: something else has it already.
 * `changed`: the first name belongs to another file now, or to none. */
export async function addName(
  files: LibraryFiles,
  from: string,
  to: string,
): Promise<'added' | 'taken' | 'changed'> {
  const file = await files.look(from);
  if (!file?.isFile) return 'changed';
  try {
    await files.link(from, to);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      const there = await files.look(to);
      return there && sameFile(file, there) ? 'added' : 'taken';
    }
    if (errorCode(error) === 'ENOENT' && !await files.look(from)) {
      return 'changed';
    }
    throw error;
  }
  const [first, second] = [await files.look(from), await files.look(to)];
  if (first && second && sameFile(first, second) && second.isFile) {
    return 'added';
  }
  // Another program was faster. Only this new name is taken back.
  if (second && sameFile(file, second)) await files.unlink(to);
  return 'changed';
}

/** Whether every file here can have two names. The name goes away at once. */
export function linkProblem(
  files: LibraryFiles,
  path: string,
): Promise<TrialProblem | null> {
  return tryOut(files, 'links_unsupported', async (trial) => {
    try {
      await files.link(path, trial);
    } catch (error) {
      if (
        [
          'EPERM',
          'EXDEV',
          'ENOTSUP',
          'EOPNOTSUPP',
          'EMLINK',
          'ENOSYS',
          'EACCES',
        ].includes(errorCode(error))
      ) return false;
      throw error;
    }
    try {
      const [file, second] = [await files.look(path), await files.look(trial)];
      return !!file && !!second && sameFile(file, second);
    } finally {
      await files.unlink(trial);
    }
  });
}

/** Gives a file its name back, or the next free one like it. */
async function putBack(
  files: LibraryFiles,
  aside: string,
  path: string,
): Promise<string> {
  const stem = path.slice(0, path.length - extname(path).length);
  for (let n = 0;; n++) {
    const name = n ? `${stem} (${n})${extname(path)}` : path;
    try {
      await files.link(aside, name);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        await files.mkdir(dirname(path), true);
        n--;
        continue;
      }
      if (errorCode(error) !== 'EEXIST') throw error;
      const [file, there] = [await files.look(aside), await files.look(name)];
      if (!file || !there || !sameFile(file, there)) continue;
    }
    await files.unlink(aside);
    return name;
  }
}

export interface NameSteps {
  /** The name is aside, and not gone yet. */
  aside?(): Promise<void>;
}

/** Takes a name away from a file that also has the name `keep`. The name goes
 * aside first: whatever another program puts at this place meanwhile is
 * recognized there, and goes back. Returns where such a file is now. */
export async function removeName(
  files: LibraryFiles,
  path: string,
  keep: string,
  label: string,
  steps: NameSteps = {},
): Promise<string | null> {
  const [file, kept] = [await files.look(path), await files.look(keep)];
  if (!file || !kept || !sameFile(file, kept)) return null;
  const aside = join(
    await movingFolder(files),
    `${label}~${crypto.randomUUID()}`,
  );
  try {
    await files.rename(path, aside);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  await steps.aside?.();
  return await clearAside(files, aside, path, keep);
}

async function clearAside(
  files: LibraryFiles,
  aside: string,
  path: string,
  keep: string,
): Promise<string | null> {
  const [file, kept] = [await files.look(aside), await files.look(keep)];
  if (!file) return null;
  if (kept && sameFile(file, kept)) {
    await files.unlink(aside);
    return null;
  }
  return await putBack(files, aside, path);
}

/** The labels of the names that are aside, without the folder being made. */
export async function labelsAside(files: LibraryFiles): Promise<string[]> {
  if (!await hasMovingFolder(files)) return [];
  const labels = new Set<string>();
  for (const { name } of await files.list(join(files.root, ownFolder))) {
    if (name.includes('~')) labels.add(name.slice(0, name.lastIndexOf('~')));
  }
  return [...labels];
}

/** What a stop left aside goes away, or back to its place if another program had
 * put it there. `places` has the two names of each label. */
export async function clearLeftAside(
  files: LibraryFiles,
  places: ReadonlyMap<string, { path: string; keep: string }>,
): Promise<string[]> {
  const folder = await movingFolder(files);
  const back: string[] = [];
  for (const { name } of await files.list(folder)) {
    const place = places.get(name.slice(0, name.lastIndexOf('~')));
    if (!place) continue;
    const aside = join(folder, name);
    const path = await clearAside(files, aside, place.path, place.keep);
    if (path) back.push(path);
  }
  return back;
}

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const trialName = new RegExp(`^(${uuid})\\.${uuid}$`);

/** Trials that a stop left behind. They never were a file's own name. Those of
 * this life are still going on and go away by themselves. */
export async function clearTrials(files: LibraryFiles): Promise<void> {
  const folder = await movingFolder(files);
  for (const entry of await files.list(folder)) {
    const [, owner] = trialName.exec(entry.name) ?? [];
    if (!owner || owner === files.life.key) continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory) await files.rmdir(path);
    else await files.unlink(path);
  }
}

/** Deno's `access` only compares permissions, and a read-only mount leaves them
 * as they are. To take away a folder that nobody has changes nothing, and the
 * system says first whether anything here can be changed. */
export async function writable(
  files: LibraryFiles,
  path: string,
  takeAway: (path: string) => Promise<void> = files.rmdir,
): Promise<boolean> {
  try {
    await files.access(path, constants.W_OK | constants.X_OK);
    await takeAway(join(path, crypto.randomUUID())).catch((error) => {
      unlessEnded(error);
      if (errorCode(error) === 'EROFS') throw error;
    });
    return true;
  } catch (error) {
    if (isRefusal(error)) return false;
    throw error;
  }
}

export const libraryTrials = { writable, linkProblem, accessProblem };

/** In some shared folders only the owner may take a name away. */
export function mayRemove(
  folder: Deno.FileInfo,
  file: Deno.FileInfo,
  uid = Deno.uid(),
): boolean {
  const sticky = (folder.mode! & 0o1000) !== 0;
  return !sticky || uid === 0 || uid === folder.uid || uid === file.uid;
}

/** The entry that some systems would mix up with this name. */
export async function twinOf(
  files: LibraryFiles,
  path: string,
  key: (name: string) => string,
): Promise<string | null> {
  const name = basename(path);
  try {
    for (const entry of await files.list(dirname(path))) {
      if (entry.name !== name && key(entry.name) === key(name)) {
        return entry.name;
      }
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  return null;
}
