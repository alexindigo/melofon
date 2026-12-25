import type { AdminLibrary, ScanMode } from '../protocol/admin.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { ApiClient } from './api.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

type LibraryFields = Pick<AdminLibrary, 'name' | 'path'>;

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
  const { data } = await api.request<ApiResponse<'POST /admin/libraries'>>(
    libraryRoot,
    {
      method: 'POST',
      body: { ...fields },
      priority: 'interactive',
    },
  );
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
          ApiResponse<'GET /admin/libraries'>
        >(ports, right, libraryRoot, { signal });
        return libraries;
      },
      (changes) =>
        changes.libraries?.aspects.includes('configuration') ?? false,
    );
  }

  function update(id: string, fields: Partial<LibraryFields>) {
    return adminRequest<ApiResponse<'PATCH /admin/libraries/{id}'>>(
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
      const { scan } = await adminRequest<
        ApiResponse<'GET /admin/scans/current'>
      >(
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
      return adminRequest<ApiResponse<'GET /admin/scans/last/problems'>>(
        ports,
        scansRight,
        `${scansRoot}/last/problems`,
        { signal },
      );
    }, (changes) => changes.libraries?.aspects.includes('catalog') ?? false);
  }

  function startScan(mode: ScanMode, target?: ScanTarget) {
    return adminRequest<ApiResponse<'POST /admin/scans'>>(
      ports,
      scansRight,
      scansRoot,
      {
        method: 'POST',
        priority: 'interactive',
        body: { mode, ...target },
      },
    );
  }

  return { list, update, remove, scan, problems, startScan };
}
