import type { LibraryStats, LogPage, ScanStatus } from './types.ts';
import { instantMs } from './time.ts';

export function libraryStatsPayload(stats: LibraryStats | null) {
  if (stats === null) return null;
  const { lastScanStartedAt, lastScanEndedAt, ...rest } = stats;
  return {
    ...rest,
    lastScanStartedAtMs: instantMs(lastScanStartedAt),
    lastScanEndedAtMs: instantMs(lastScanEndedAt),
  };
}

export function scanPayload(
  { lastScanMs, lastScanStartedMs, startedAt, ...scan }: ScanStatus,
) {
  return {
    ...scan,
    lastScanEndedAtMs: lastScanMs,
    lastScanStartedAtMs: lastScanStartedMs,
    startedAtMs: startedAt === undefined ? undefined : instantMs(startedAt),
  };
}

export function logPayload({ records, next }: LogPage) {
  return { records: records.map(logRecordPayload), next };
}

function logRecordPayload({ time, ...record }: LogPage['records'][number]) {
  return { ...record, recordedAtMs: instantMs(time) };
}
