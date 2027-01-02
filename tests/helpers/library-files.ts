import {
  type LibraryFiles,
  lifeOf,
  setLibraries,
  withFiles,
} from '../../src/library-files.ts';

/** These folders as libraries, in which nobody looks for songs. */
export const librariesAt = (...roots: string[]) =>
  roots.map((path) => ({ id: path, path }));

/** The files below `root`, as of a library which nobody else knows. */
export async function lend<T>(
  root: string,
  work: (files: LibraryFiles) => Promise<T>,
): Promise<T> {
  const library = { id: 'lent', path: root };
  setLibraries([library]);
  try {
    return await withFiles(lifeOf(library), work);
  } finally {
    setLibraries([]);
  }
}
