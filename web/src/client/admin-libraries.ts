import { ApiError } from '../protocol/errors.ts';
import type { Page } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

interface LibraryFields {
  name: string;
  path: string;
}

export interface AdminLibrary extends LibraryFields {
  id: string;
  isAvailable: boolean;
}

interface ScanScope {
  libraries: string[] | null;
  folder: { libraryId: string; path: string } | null;
}

type ScanSelection = ScanScope & { scopes: ScanScope[] | null };
export type ScanMode = 'quick' | 'full';
export type ScanTarget = { libraries: string[] } | {
  folder: { libraryId: string; path: string };
};
export type ScanScopeKind = 'all' | 'library' | 'folder';

export function scanTarget(
  scope: ScanScopeKind,
  libraryId: string,
  path: string,
): ScanTarget | undefined {
  if (scope === 'all') return undefined;
  if (!libraryId) throw new Error('Choose a library to scan.');
  return scope === 'library'
    ? { libraries: [libraryId] }
    : { folder: { libraryId, path } };
}

interface Scan {
  isScanning: boolean;
  lastScanEndedAtMs: number | null;
  lastScanStartedAtMs: number | null;
  lastError: string | null;
  queued: { mode: ScanMode; scope: ScanSelection } | null;
  phase: 'walking' | 'reading' | 'publishing' | null;
  mode: ScanMode | null;
  scope: ScanSelection | null;
  librariesDone: number | null;
  librariesTotal: number | null;
  filesSeen: number | null;
  filesRead: number | null;
  problems: number | null;
}

interface ScanProblems extends Page {
  problems: {
    libraryId: string;
    path: string;
    message: string;
    kind: string;
  }[];
  isTruncated: boolean;
}

const libraryRoot = '/admin/libraries';
const scansRoot = '/admin/scans';
const pathErrors: Readonly<Record<string, string>> = {
  path_not_absolute: 'Enter an absolute folder path on the server.',
  path_not_found: 'That folder does not exist on the server.',
  path_not_directory: 'That path is not a folder.',
  path_unreadable: 'Melofon cannot read that folder.',
  path_overlaps: 'The folder overlaps an existing library.',
  path_duplicate: 'That folder is already a library.',
  path_in_data_dir: 'Choose a folder outside the server data directory.',
  path_outside_library: 'Enter a relative folder path inside the library.',
};

export function libraryPathError(error: unknown): string | undefined {
  return error instanceof ApiError && Object.hasOwn(pathErrors, error.code)
    ? pathErrors[error.code]
    : undefined;
}

// Also used by the first-library onboarding flow after its right check.
export async function addLibraryRoot(api: ApiClient, fields: LibraryFields) {
  const { data } = await api.request<{ library: AdminLibrary }>(libraryRoot, {
    method: 'POST',
    body: { ...fields },
    priority: 'interactive',
  });
  return data;
}

export function createAdminLibraries(ports: SettingsPorts) {
  const right = 'admin.libraries';
  const scansRight = 'admin.scans';

  function list() {
    return createSettingsRead(
      ports,
      async function read(signal) {
        const { libraries } = await adminRequest<
          Page & { libraries: AdminLibrary[] }
        >(ports, right, libraryRoot, { signal });
        return libraries;
      },
      (changes) =>
        changes.libraries?.aspects.includes('configuration') ?? false,
    );
  }

  function update(id: string, fields: Partial<LibraryFields>) {
    return adminRequest<{ library: AdminLibrary }>(
      ports,
      right,
      `${libraryRoot}/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: fields, priority: 'interactive' },
    );
  }

  function remove(id: string) {
    return adminRequest<void>(
      ports,
      right,
      `${libraryRoot}/${encodeURIComponent(id)}`,
      { method: 'DELETE', priority: 'interactive' },
    );
  }

  function scan() {
    return createSettingsRead(ports, async function read(signal) {
      const { scan } = await adminRequest<{ scan: Scan }>(
        ports,
        scansRight,
        `${scansRoot}/current`,
        { signal },
      );
      return scan;
    }, (changes) => !!changes.scans);
  }

  function problems() {
    return createSettingsRead(ports, function read(signal) {
      return adminRequest<ScanProblems>(
        ports,
        scansRight,
        `${scansRoot}/last/problems`,
        { signal },
      );
    }, (changes) => changes.libraries?.aspects.includes('catalog') ?? false);
  }

  function startScan(mode: ScanMode, target?: ScanTarget) {
    return adminRequest<{ scan: Scan }>(ports, scansRight, scansRoot, {
      method: 'POST',
      priority: 'interactive',
      body: { mode, ...target },
    });
  }

  return { list, update, remove, scan, problems, startScan };
}
