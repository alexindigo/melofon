import { isAbsolute, relative, resolve } from 'node:path';
import { LibraryError } from './library-errors.ts';
import { realLibraryPath, statLibraryFile } from './library-files.ts';

export interface ScanScope {
  libraries?: string[];
  folder?: { libraryId: string; path: string };
}
/** A union is needed when queued folder requests are disjoint. Never widen it. */
export type ScanSelection = ScanScope & { scopes?: ScanScope[] };

export function mergeScanScopes(
  a: ScanSelection,
  b: ScanSelection,
): ScanSelection {
  const scopes = [...(a.scopes ?? [a]), ...(b.scopes ?? [b])];
  if (scopes.some((s) => !s.libraries && !s.folder)) return {};
  const libraries = [...new Set(scopes.flatMap((s) => s.libraries ?? []))]
    .sort();
  const folders = scopes.flatMap((s) => s.folder ? [s.folder] : [])
    .filter((f, i, all) =>
      !libraries.includes(f.libraryId) &&
      !all.some((p, j) =>
        p.libraryId === f.libraryId && withinScanPath(f.path, p.path) &&
        (p.path !== f.path || j < i)
      )
    ).sort((x, y) =>
      x.libraryId.localeCompare(y.libraryId) || x.path.localeCompare(y.path)
    );
  const union: ScanScope[] = [
    ...(libraries.length ? [{ libraries }] : []),
    ...folders.map((folder) => ({ folder })),
  ];
  return union.length === 1 ? union[0] : { scopes: union };
}

export function scanTargets(scope: ScanSelection, sources: { id: string }[]) {
  const scopes = scope.scopes ?? [scope];
  return sources.flatMap((source) => {
    if (
      scopes.some((s) =>
        !s.folder && (!s.libraries || s.libraries.includes(source.id))
      )
    ) {
      return [{ library: source.id, path: '' }];
    }
    const folders = [
      ...new Set(
        scopes.flatMap((s) =>
          s.folder?.libraryId === source.id ? [s.folder.path] : []
        ),
      ),
    ];
    // One inside another would have its files read, and written, twice.
    return folders.filter((path) =>
      !folders.some((other) => other !== path && withinScanPath(path, other))
    ).map((path) => ({ library: source.id, path }));
  });
}
export interface ScanCoverage {
  libraries: string[];
  folder?: { library: string; path: string };
  targets?: { library: string; path: string }[];
  excluded: { library: string; path: string }[];
}
export const withinScanPath = (path: string, parent: string) =>
  parent === '' || path === parent || path.startsWith(`${parent}/`);

/** The same effective coverage governs deletion, retention and move eligibility. */
export function covered(coverage: ScanCoverage, library: string, path: string) {
  return coverage.libraries.includes(library) &&
    (!coverage.targets ||
      coverage.targets.some((t) =>
        t.library === library && withinScanPath(path, t.path)
      )) &&
    (!coverage.folder || (coverage.folder.library === library &&
      withinScanPath(path, coverage.folder.path))) &&
    !excluded(coverage, library, path);
}

/** Whether something on the way to this place could not be read. */
export function excluded(
  coverage: ScanCoverage,
  library: string,
  path: string,
): boolean {
  return coverage.excluded.some((e) =>
    e.library === library && withinScanPath(path, e.path)
  );
}

/** Whether the scan was meant for everything, whatever it could then read. */
export function coversLibraries(
  coverage: Pick<ScanCoverage, 'libraries' | 'targets'>,
  libraries: readonly { id: string }[],
): boolean {
  return libraries.every(({ id }) =>
    coverage.libraries.includes(id) &&
    (!coverage.targets ||
      coverage.targets.some((t) => t.library === id && t.path === ''))
  );
}

/** Only a complete observation of every root can prove an unknown song absent. */
export function completeScanCoverage(
  coverage: ScanCoverage,
  libraries: readonly { id: string }[],
): boolean {
  return coverage.excluded.length === 0 &&
    libraries.every(({ id }) => covered(coverage, id, ''));
}

/** Scopes of a queued union whose library or folder still exists. One that went
 * away before its turn must not stop the others. */
export async function currentScanScopes(
  scopes: ScanScope[],
  sources: { id: string; path: string }[],
): Promise<ScanScope[]> {
  const current = await Promise.all(scopes.map(async (scope) => {
    const libraries = scope.libraries?.filter((id) =>
      sources.some((source) => source.id === id)
    );
    if (libraries?.length === 0) return [];
    try {
      return [
        await validateScanScope(
          libraries ? { ...scope, libraries } : scope,
          sources,
        ),
      ];
    } catch (error) {
      if (error instanceof LibraryError && error.code === 'not_found') {
        return [];
      }
      throw error;
    }
  }));
  return current.flat();
}

/** The same for what a scan was asked for. It can have waited for its turn, and
 * without its library or folder nothing is left to do. */
export async function currentSelection(
  selection: ScanSelection,
  sources: { id: string; path: string }[],
): Promise<ScanSelection> {
  if (selection.scopes) {
    return { scopes: await currentScanScopes(selection.scopes, sources) };
  }
  const [left] = await currentScanScopes([selection], sources);
  return left ?? { scopes: [] };
}

export async function validateScanScope(
  input: ScanScope,
  sources: { id: string; path: string }[],
): Promise<ScanScope> {
  const invalid = () => {
    throw new LibraryError('invalid_field', 'Invalid scan scope');
  };
  const exists = (id: unknown) => {
    if (typeof id !== 'string' || !id) return invalid();
    const source = sources.find((s) => s.id === id);
    if (!source) throw new LibraryError('not_found', 'Library not found');
    return source;
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return invalid();
  }
  if (input.libraries !== undefined && input.folder !== undefined) {
    return invalid();
  }
  if (input.libraries !== undefined) {
    if (!Array.isArray(input.libraries) || !input.libraries.length) {
      return invalid();
    }
    for (const id of input.libraries) exists(id);
    return { libraries: [...new Set(input.libraries)] };
  }
  if (input.folder !== undefined) {
    const folder = input.folder;
    if (
      !folder || typeof folder !== 'object' || Array.isArray(folder) ||
      Object.keys(folder).some((k) => !['libraryId', 'path'].includes(k)) ||
      typeof folder.path !== 'string' || folder.path.includes('\0')
    ) return invalid();
    const source = exists(folder.libraryId);
    const outside = () => {
      throw new LibraryError(
        'path_outside_library',
        'Folder is outside its library',
      );
    };
    if (isAbsolute(folder.path)) return outside();
    const rel = relative(source.path, resolve(source.path, folder.path));
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      return outside();
    }
    if (rel.split('/').some((part) => part.startsWith('.'))) return invalid();
    try {
      const actual = await realLibraryPath(resolve(source.path, rel));
      const root = await realLibraryPath(source.path);
      const canonical = relative(root, actual);
      if (
        canonical === '..' || canonical.startsWith('../') ||
        isAbsolute(canonical)
      ) return outside();
      if (canonical.split('/').some((part) => part.startsWith('.'))) {
        return invalid();
      }
      if (!(await statLibraryFile(actual)).isDirectory) return invalid();
      return { folder: { libraryId: source.id, path: canonical } };
    } catch (error) {
      if (error instanceof LibraryError) throw error;
      if (error instanceof Deno.errors.NotFound) {
        throw new LibraryError('not_found', 'Folder not found');
      }
      // An unreadable existing folder is a valid scope: the scan records it.
      if (error instanceof Deno.errors.PermissionDenied) {
        return { folder: { libraryId: source.id, path: rel } };
      }
      return invalid();
    }
  }
  return {};
}
