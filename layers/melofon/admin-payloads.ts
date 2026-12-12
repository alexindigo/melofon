import type {
  Hat,
  HatContext,
  Library,
  LibraryStats,
  LogPage,
  Plugin,
  PluginDetail,
  ScanProblems,
  ScanScope,
  ScanSelection,
  ScanStatus,
  Setting,
} from './types.ts';
import { withApiIdentity } from './discovery.ts';
import { instantMs } from './time.ts';

const problemKinds = {
  folder_unreadable: 'folderUnreadable',
  root_unavailable: 'rootUnavailable',
  tags_unreadable: 'tagsUnreadable',
  no_streams: 'noStreams',
  fingerprint_failed: 'fingerprintFailed',
} as const;

export function scanProblemsPayload(
  { problems, truncated, ...page }: ScanProblems,
) {
  return {
    ...page,
    problems: problems.map(({ kind, ...problem }) => ({
      ...problem,
      kind: problemKinds[kind],
    })),
    isTruncated: truncated,
  };
}

export function pluginPayload<T extends Plugin>(
  { version, error, network, ...plugin }: T,
) {
  return {
    ...plugin,
    version: version ?? null,
    error: error ?? null,
    network: {
      approvedHosts: network.approvedHosts,
      requestedHosts: network.requestedHosts.map((
        { host, reason, ratePerMinute },
      ) => ({
        host,
        reason: reason ?? null,
        ratePerMinute: ratePerMinute ?? null,
      })),
    },
  };
}

export function pluginDetailPayload({ enabled, ...plugin }: PluginDetail) {
  return { ...pluginPayload(plugin), isEnabled: enabled };
}

export function pluginChangeInput(body: Record<string, unknown>) {
  const { isEnabled, ...change } = body;
  return Object.hasOwn(body, 'isEnabled')
    ? { ...change, enabled: isEnabled }
    : change;
}

const warningCodes = new Map([
  ['no_library', 'noLibrary'],
  ['library_unavailable', 'libraryUnavailable'],
  ['scan_failed', 'scanFailed'],
  ['hat_failed', 'hatFailed'],
  ['restart_required', 'restartRequired'],
  ['log_dropped', 'logDropped'],
]);

export function serverPayload(
  { startedAt, listens, hats, warnings, ...server }: Awaited<
    ReturnType<HatContext['app']['server']['get']>
  >,
) {
  return withApiIdentity({
    ...server,
    startedAtMs: instantMs(startedAt),
    listens: listens ?? null,
    hats: hats == null ? null : {
      active: hats.active,
      failed: hats.failed,
      isRestartRequired: hats.restartRequired,
    },
    warnings: warnings?.map(({ code, message }) => ({
      code: warningCodes.get(code) ?? code,
      message,
    })) ?? null,
  });
}

export function libraryStatsPayload(stats: LibraryStats | null) {
  if (stats === null) return null;
  const {
    songs,
    albums,
    artists,
    files,
    problems,
    available,
    lastScanStartedAt,
    lastScanEndedAt,
    ...rest
  } = stats;
  return {
    ...rest,
    songCount: songs,
    albumCount: albums,
    artistCount: artists,
    fileCount: files,
    problemCount: problems,
    isAvailable: available,
    lastScanStartedAtMs: instantMs(lastScanStartedAt),
    lastScanEndedAtMs: instantMs(lastScanEndedAt),
  };
}

function scanScopePayload({ libraries, folder }: ScanScope) {
  return { libraries: libraries ?? null, folder: folder ?? null };
}

function scanSelectionPayload(selection: ScanSelection) {
  return {
    ...scanScopePayload(selection),
    scopes: selection.scopes?.map(scanScopePayload) ?? null,
  };
}

export function scanPayload(scan: ScanStatus) {
  return {
    isScanning: scan.scanning,
    count: scan.count,
    folderCount: scan.folderCount,
    lastScanEndedAtMs: scan.lastScanMs,
    lastScanStartedAtMs: scan.lastScanStartedMs,
    lastError: scan.lastError,
    queued: scan.queued == null ? null : {
      mode: scan.queued.mode,
      scope: scanSelectionPayload(scan.queued.scope),
    },
    phase: scan.phase ?? null,
    mode: scan.mode ?? null,
    scope: scan.scope === undefined ? null : scanSelectionPayload(scan.scope),
    librariesDone: scan.librariesDone ?? null,
    librariesTotal: scan.librariesTotal ?? null,
    filesSeen: scan.filesSeen ?? null,
    filesRead: scan.filesRead ?? null,
    problems: scan.problems ?? null,
    startedAtMs: instantMs(scan.startedAt ?? null),
    elapsedMs: scan.elapsedMs ?? null,
  };
}

export function libraryPayload({ available, ...library }: Library) {
  return { ...library, isAvailable: available };
}

export function hatPayload(
  { active, pendingRestart, setup, errors, ...hat }: Hat,
) {
  return {
    ...hat,
    isActive: active,
    isPendingRestart: pendingRestart,
    isSetup: setup,
    errors: errors.map(({ file, ...error }) => ({
      ...error,
      file: file ?? null,
    })),
  };
}

export function hatsPayload(
  { hats, restartRequired }: { hats: Hat[]; restartRequired: boolean },
) {
  return { hats: hats.map(hatPayload), isRestartRequired: restartRequired };
}

export function settingPayload(
  { writeOnly, invalid, isSet, default: fallback, value, ...setting }: Setting,
) {
  return {
    ...setting,
    default: writeOnly ? null : fallback ?? null,
    value: writeOnly ? null : value ?? null,
    isWriteOnly: writeOnly,
    isInvalid: !writeOnly && invalid === true,
    isSet: writeOnly && isSet === true,
  };
}

export function logPayload({ records, next }: LogPage) {
  return { records: records.map(logRecordPayload), next };
}

function logRecordPayload({ time, ...record }: LogPage['records'][number]) {
  return { ...record, recordedAtMs: instantMs(time) };
}
