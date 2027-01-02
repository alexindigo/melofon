// Gives a file another name within its library. No step replaces a file, and a
// name is taken away only when the same file has another one. All paths here are
// absolute and inside `root`, a library's folder.
import { constants } from 'node:fs';
import { access, link, mkdir, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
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

/** What is at this place, without following a link. */
export async function look(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(errorCode(error))) return null;
    throw error;
  }
}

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

export async function movingFolder(root: string): Promise<string> {
  let path = root;
  for (const name of ownFolder.split('/')) {
    path = join(path, name);
    await mkdir(path).catch((error) => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
    if (!(await Deno.lstat(path)).isDirectory) {
      throw new Error(`Not a folder: ${path}`);
    }
  }
  return path;
}

/** Something has moved in this library before. */
export async function hasMovingFolder(root: string): Promise<boolean> {
  return (await look(join(root, ownFolder)))?.isDirectory ?? false;
}

export const accessOf = (
  { uid, gid, mode }: Deno.FileInfo,
): FolderAccess => ({ uid: uid!, gid: gid!, mode: mode! & 0o7777 });

const sameAccess = (a: FolderAccess, b: FolderAccess) =>
  a.uid === b.uid && a.gid === b.gid && a.mode === b.mode;

/** As far as this process may. Returns whether all of it is as wanted. */
async function setAccess(path: string, wanted: FolderAccess): Promise<boolean> {
  const refused = (error: unknown) => {
    if (
      !['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL']
        .includes(errorCode(error))
    ) throw error;
  };
  const now = accessOf(await Deno.lstat(path));
  if (now.uid !== wanted.uid) {
    await Deno.chown(path, wanted.uid, null).catch(refused);
  }
  if (now.gid !== wanted.gid) {
    await Deno.chown(path, null, wanted.gid).catch(refused);
  }
  // Another owner clears some of these bits, so they come last.
  await Deno.chmod(path, wanted.mode).catch(refused);
  return sameAccess(accessOf(await Deno.lstat(path)), wanted);
}

/** Tells the trials of this process from those which an earlier one left. */
const thisProcess = crypto.randomUUID();
async function trialPath(root: string): Promise<string> {
  return join(
    await movingFolder(root),
    `${thisProcess}.${crypto.randomUUID()}`,
  );
}

/** What a library can't do. */
export type TrialProblem = Extract<
  RelocationProblemCode,
  'library_read_only' | 'links_unsupported' | 'folder_access'
>;

/** Null when it works. Where not even the trial may be made, nothing can. */
async function tryOut(
  root: string,
  problem: TrialProblem,
  works: (trial: string) => Promise<boolean>,
): Promise<TrialProblem | null> {
  try {
    return await works(await trialPath(root)) ? null : problem;
  } catch (error) {
    if (isRefusal(error)) return 'library_read_only';
    throw error;
  }
}

/** Whether new folders can be like this one, tried with one that nobody sees. */
export function accessProblem(
  root: string,
  wanted: FolderAccess,
): Promise<TrialProblem | null> {
  return tryOut(root, 'folder_access', async (path) => {
    await mkdir(path);
    try {
      return await setAccess(path, wanted);
    } finally {
      await rmdir(path);
    }
  });
}

async function isEmpty(path: string): Promise<boolean> {
  for await (const _ of Deno.readDir(path)) return false;
  return true;
}

/** Makes what is missing. Paths are relative, the outermost folder first.
 * Returns every folder that has another entry or other permissions now. */
export async function makeFolders(
  root: string,
  folders: readonly MovedFolder[],
): Promise<string[]> {
  const changed = new Set<string>();
  for (const { path, access } of folders) {
    const folder = join(root, path);
    try {
      await mkdir(folder);
      changed.add(dirname(folder)).add(folder);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      if (!(await Deno.lstat(folder)).isDirectory) throw error;
      // It was made just before a stop, or nobody uses it yet.
      if (!await isEmpty(folder)) continue;
      changed.add(folder);
    }
    await setAccess(folder, access);
  }
  return [...changed];
}

/** The innermost first, and only while they are empty. */
export async function removeEmptyFolders(
  root: string,
  folders: readonly MovedFolder[],
): Promise<void> {
  const deepest = [...folders].sort((a, b) =>
    b.path.split('/').length - a.path.split('/').length
  );
  for (const { path } of deepest) {
    await rmdir(join(root, path)).catch((error) => {
      if (
        !['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'].includes(errorCode(error))
      ) throw error;
    });
  }
}

export async function syncFolder(path: string): Promise<void> {
  try {
    using folder = await Deno.open(path, { read: true });
    await folder.sync();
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
  from: string,
  to: string,
): Promise<'added' | 'taken' | 'changed'> {
  const file = await look(from);
  if (!file?.isFile) return 'changed';
  try {
    await link(from, to);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      const there = await look(to);
      return there && sameFile(file, there) ? 'added' : 'taken';
    }
    if (errorCode(error) === 'ENOENT' && !await look(from)) return 'changed';
    throw error;
  }
  const [first, second] = [await look(from), await look(to)];
  if (first && second && sameFile(first, second) && second.isFile) {
    return 'added';
  }
  // Another program was faster. Only this new name is taken back.
  if (second && sameFile(file, second)) await unlink(to);
  return 'changed';
}

/** Whether every file here can have two names. The name goes away at once. */
export function linkProblem(
  root: string,
  path: string,
): Promise<TrialProblem | null> {
  return tryOut(root, 'links_unsupported', async (trial) => {
    try {
      await link(path, trial);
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
      const [file, second] = [await look(path), await look(trial)];
      return !!file && !!second && sameFile(file, second);
    } finally {
      await unlink(trial);
    }
  });
}

/** Gives a file its name back, or the next free one like it. */
async function putBack(aside: string, path: string): Promise<string> {
  const stem = path.slice(0, path.length - extname(path).length);
  for (let n = 0;; n++) {
    const name = n ? `${stem} (${n})${extname(path)}` : path;
    try {
      await link(aside, name);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        await mkdir(dirname(path), { recursive: true });
        n--;
        continue;
      }
      if (errorCode(error) !== 'EEXIST') throw error;
      const [file, there] = [await look(aside), await look(name)];
      if (!file || !there || !sameFile(file, there)) continue;
    }
    await unlink(aside);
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
  root: string,
  path: string,
  keep: string,
  label: string,
  steps: NameSteps = {},
): Promise<string | null> {
  const [file, kept] = [await look(path), await look(keep)];
  if (!file || !kept || !sameFile(file, kept)) return null;
  const aside = join(
    await movingFolder(root),
    `${label}~${crypto.randomUUID()}`,
  );
  try {
    await Deno.rename(path, aside);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  await steps.aside?.();
  return await clearAside(aside, path, keep);
}

async function clearAside(
  aside: string,
  path: string,
  keep: string,
): Promise<string | null> {
  const [file, kept] = [await look(aside), await look(keep)];
  if (!file) return null;
  if (kept && sameFile(file, kept)) {
    await unlink(aside);
    return null;
  }
  return await putBack(aside, path);
}

/** The labels of the names that are aside, without the folder being made. */
export async function labelsAside(root: string): Promise<string[]> {
  if (!await hasMovingFolder(root)) return [];
  const labels = new Set<string>();
  for await (const { name } of Deno.readDir(join(root, ownFolder))) {
    if (name.includes('~')) labels.add(name.slice(0, name.lastIndexOf('~')));
  }
  return [...labels];
}

/** What a stop left aside goes away, or back to its place if another program had
 * put it there. `places` has the two names of each label. */
export async function clearLeftAside(
  root: string,
  places: ReadonlyMap<string, { path: string; keep: string }>,
): Promise<string[]> {
  const folder = await movingFolder(root);
  const left: string[] = [];
  for await (const entry of Deno.readDir(folder)) left.push(entry.name);
  const back: string[] = [];
  for (const name of left) {
    const place = places.get(name.slice(0, name.lastIndexOf('~')));
    if (!place) continue;
    const path = await clearAside(join(folder, name), place.path, place.keep);
    if (path) back.push(path);
  }
  return back;
}

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const trialName = new RegExp(`^(${uuid})\\.${uuid}$`);

/** Trials that a stop left behind. They never were a file's own name. Those of
 * this process are still going on and go away by themselves. */
export async function clearTrials(root: string): Promise<void> {
  const folder = await movingFolder(root);
  for await (const entry of Deno.readDir(folder)) {
    const [, owner] = trialName.exec(entry.name) ?? [];
    if (!owner || owner === thisProcess) continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory) await rmdir(path);
    else await unlink(path);
  }
}

/** Deno's `access` only compares permissions, and a read-only mount leaves them
 * as they are. To take away a folder that nobody has changes nothing, and the
 * system says first whether anything here can be changed. */
export async function writable(
  path: string,
  takeAway: (path: string) => Promise<void> = rmdir,
): Promise<boolean> {
  try {
    await access(path, constants.W_OK | constants.X_OK);
    await takeAway(join(path, crypto.randomUUID())).catch((error) => {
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
  path: string,
  key: (name: string) => string,
): Promise<string | null> {
  const name = basename(path);
  try {
    for await (const entry of Deno.readDir(dirname(path))) {
      if (entry.name !== name && key(entry.name) === key(name)) {
        return entry.name;
      }
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  return null;
}
