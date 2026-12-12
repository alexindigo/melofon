import type {
  Hat,
  HatContext,
  Library,
  LibraryStats,
  LogPage,
  PluginDetail,
  ScanProblems,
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

export function pluginDetailPayload({ enabled, ...plugin }: PluginDetail) {
  return { ...plugin, isEnabled: enabled };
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
  { startedAt, hats, warnings, ...server }: Awaited<
    ReturnType<HatContext['app']['server']['get']>
  >,
) {
  return withApiIdentity({
    ...server,
    startedAtMs: instantMs(startedAt),
    ...(hats &&
      {
        hats: {
          active: hats.active,
          failed: hats.failed,
          isRestartRequired: hats.restartRequired,
        },
      }),
    ...(warnings &&
      {
        warnings: warnings.map(({ code, message }) => ({
          code: warningCodes.get(code) ?? code,
          message,
        })),
      }),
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

export function scanPayload(
  { lastScanMs, lastScanStartedMs, startedAt, scanning, ...scan }: ScanStatus,
) {
  return {
    ...scan,
    isScanning: scanning,
    lastScanEndedAtMs: lastScanMs,
    lastScanStartedAtMs: lastScanStartedMs,
    startedAtMs: startedAt === undefined ? undefined : instantMs(startedAt),
  };
}

export function libraryPayload({ available, ...library }: Library) {
  return { ...library, isAvailable: available };
}

export function hatPayload({ active, pendingRestart, setup, ...hat }: Hat) {
  return {
    ...hat,
    isActive: active,
    isPendingRestart: pendingRestart,
    isSetup: setup,
  };
}

export function hatsPayload(
  { hats, restartRequired }: { hats: Hat[]; restartRequired: boolean },
) {
  return { hats: hats.map(hatPayload), isRestartRequired: restartRequired };
}

export function settingPayload({ writeOnly, invalid, ...setting }: Setting) {
  return { ...setting, isWriteOnly: writeOnly, isInvalid: invalid };
}

export function logPayload({ records, next }: LogPage) {
  return { records: records.map(logRecordPayload), next };
}

function logRecordPayload({ time, ...record }: LogPage['records'][number]) {
  return { ...record, recordedAtMs: instantMs(time) };
}
