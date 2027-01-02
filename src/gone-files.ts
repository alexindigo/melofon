// Whether a known file is gone, for a scan that did not look at its folder.
import { join } from 'node:path';
import { libraryCall } from './library-files.ts';

/** An empty folder is what is left of a disk that is not mounted. */
async function hasEntries(root: string): Promise<boolean> {
  try {
    return await libraryCall(root, async () => {
      for await (const _entry of Deno.readDir(root)) return true;
      return false;
    });
  } catch {
    // Whatever the reason, nobody can tell what is in it.
    return false;
  }
}

/** The library is asked after the file was missed, and each time: its disk can go
 * away at any moment, and then nothing is known about its files. */
export function createGoneCheck(
  libraries: readonly { id: string; path: string }[],
): (libraryId: string, path: string) => Promise<boolean> {
  return async (libraryId, path) => {
    const root = libraries.find(({ id }) => id === libraryId)?.path;
    if (root === undefined) return false;
    try {
      await libraryCall(root, () => Deno.lstat(join(root, path)));
      return false;
    } catch (error) {
      // Any other failure leaves open whether the file is there.
      if (!(error instanceof Deno.errors.NotFound)) return false;
    }
    return await hasEntries(root);
  };
}
