// Whether a known file is gone, for a scan that did not look at its folder.
import { join } from 'node:path';

/** Asks only once per library whether it is there. An empty folder is what is
 * left of a disk that is not mounted, and says nothing about its files. */
export function createGoneCheck(
  libraries: readonly { id: string; path: string }[],
): (libraryId: string, path: string) => Promise<boolean> {
  const present = new Map<string, Promise<boolean>>();
  async function hasEntries(root: string): Promise<boolean> {
    try {
      for await (const _entry of Deno.readDir(root)) return true;
    } catch {
      // Whatever the reason, nobody can tell what is in it.
    }
    return false;
  }
  return async (libraryId, path) => {
    const root = libraries.find(({ id }) => id === libraryId)?.path;
    if (root === undefined) return false;
    const known = present.get(libraryId) ?? hasEntries(root);
    present.set(libraryId, known);
    if (!await known) return false;
    try {
      await Deno.lstat(join(root, path));
      return false;
    } catch (error) {
      // Any other failure leaves open whether the file is there.
      return error instanceof Deno.errors.NotFound;
    }
  };
}
