// Private temporary folders for songs outside a library. Nothing here knows a
// client's file name, and only generated names are ever removed.
import { chmod, mkdir, rmdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { cleanReceiveParts } from './file-receive.ts';

const requestName = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
/** The tag writer's private copy, see createTagWriter. */
const writerCopyName = /^\.tags-[A-Za-z0-9]+$/;

function cleanupPath(dataDir: string) {
  return join(resolve(dataDir), 'cleanup');
}

async function checkCleanupDirectory(path: string) {
  const info = await Deno.lstat(path);
  if (info.isSymlink || !info.isDirectory) {
    throw new Error('Unsafe cleanup folder');
  }
  if ((info.mode ?? 0) & 0o077) await chmod(path, 0o700);
  return path;
}

export async function openCleanupDirectory(dataDir: string): Promise<string> {
  const path = cleanupPath(dataDir);
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'EEXIST') throw error;
  }
  return await checkCleanupDirectory(path);
}

/** Blocks this user may still fill, not the filesystem's reserved ones. */
export async function availableBytes(directory: string): Promise<bigint> {
  const { bavail, bsize } = await statfs(directory, { bigint: true });
  return bavail * bsize;
}

export async function createCleanupRequest(directory: string) {
  const path = join(directory, crypto.randomUUID());
  await mkdir(path, { mode: 0o700 });
  return path;
}

/** Remove everything generated here. When something else was put into the
 * folder, both stay, without any of our files: returns false. */
export async function removeCleanupRequest(path: string): Promise<boolean> {
  await cleanReceiveParts(path);
  for await (const entry of Deno.readDir(path)) {
    if (entry.isFile && writerCopyName.test(entry.name)) {
      await Deno.remove(join(path, entry.name));
    }
  }
  try {
    await rmdir(path);
    return true;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;
    throw error;
  }
}

/** Remove what a killed server left. Fails when any of it remains. Returns how
 * many foreign objects were left alone: a NAS puts its own into any folder. */
export async function collectCleanupRequests(dataDir: string): Promise<number> {
  let directory: string;
  try {
    directory = await checkCleanupDirectory(cleanupPath(dataDir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return 0;
    throw error;
  }
  let foreign = 0;
  const errors: unknown[] = [];
  for await (const entry of Deno.readDir(directory)) {
    try {
      if (
        !entry.isDirectory || !requestName.test(entry.name) ||
        !await removeCleanupRequest(join(directory, entry.name))
      ) foreign++;
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Cleanup files remain');
  return foreign;
}
